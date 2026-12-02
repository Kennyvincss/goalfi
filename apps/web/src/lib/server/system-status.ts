import "server-only";
import { Api } from "grammy";
import { prisma } from "@goalfi/db";
import { chainConfigFromEnv, loadAuthorityKeypair, makeConnection } from "@goalfi/chain/server";
import { alertConfigFromEnv, DEFAULT_OVERRIDE_APPROVAL_USDC, emergencyState, resolveAppUrl } from "@goalfi/services";
import { services } from "./services";
import { secretProblem, telegramConfigProblems, telegramOnVercel } from "./telegram";

export type CheckStatus = "ok" | "warn" | "error" | "info";
export interface Check {
  area: string;
  status: CheckStatus;
  detail: string;
  /** Plain-language fix, shown when something is wrong. */
  fix?: string;
}

const env = process.env;

function withTimeout<T>(p: Promise<T>, ms = 6000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timed out")), ms))]);
}

/** Admin-only health checks of the deployment's configuration, in plain language. */
export async function systemStatus(): Promise<Check[]> {
  const checks: Check[] = [];
  const onVercel = !!env.VERCEL;

  // ── Site address ──
  const app = resolveAppUrl(env);
  if (app.source === "GOALFI_APP_URL") checks.push({ area: "Site address", status: "ok", detail: app.url });
  else
    checks.push({
      area: "Site address",
      status: app.url.startsWith("https://") ? "warn" : "error",
      detail: `${app.problem}. Using ${app.url}.`,
      fix: `In Vercel → Settings → Environment Variables, set GOALFI_APP_URL to exactly ${app.url.startsWith("https://") ? app.url : "https://<your-site>.vercel.app"} (with https://, no slash at the end), then Redeploy.`,
    });

  // ── Database ──
  try {
    const users = await prisma.user.count();
    checks.push({ area: "Database", status: "ok", detail: `Connected (${users} users)` });
  } catch (e) {
    checks.push({ area: "Database", status: "error", detail: (e as Error).message.slice(0, 200), fix: "Check DATABASE_URL in Vercel and that the Neon database is connected (Storage tab)." });
  }

  // ── Solana network ──
  let cfgOk = false;
  try {
    const cfg = chainConfigFromEnv(env);
    cfgOk = true;
    const pub = (env.NEXT_PUBLIC_GOALFI_CLUSTER ?? "devnet").replace(/["\s]/g, "");
    if (pub !== cfg.cluster)
      checks.push({ area: "Solana network", status: "error", detail: `GOALFI_CLUSTER is ${cfg.cluster} but NEXT_PUBLIC_GOALFI_CLUSTER is ${pub}`, fix: "Set both to devnet, then Redeploy." });
    else checks.push({ area: "Solana network", status: "ok", detail: `${cfg.cluster} via ${cfg.rpcUrl}` });
  } catch (e) {
    const wantsMainnet = (env.GOALFI_CLUSTER ?? "").includes("mainnet");
    checks.push({
      area: "Solana network", status: "error", detail: (e as Error).message,
      fix: wantsMainnet
        ? "To run on mainnet, add GOALFI_ENABLE_MAINNET with the value I_UNDERSTAND_THE_RISKS (exactly, no quotes) for the Production environment in Vercel, and set GOALFI_RPC_URL to your mainnet RPC link. Then Redeploy. To stay on devnet instead, set GOALFI_CLUSTER=devnet."
        : "Set GOALFI_CLUSTER=devnet and GOALFI_RPC_URL=https://api.devnet.solana.com, then Redeploy.",
    });
  }

  // ── Market key ──
  if (!env.GOALFI_MARKET_AUTHORITY_SECRET) {
    checks.push({ area: "Market key", status: "error", detail: "GOALFI_MARKET_AUTHORITY_SECRET is not set: markets can't be created", fix: "Add your GoalFi wallet's private key (Step 2 of the guide) as GOALFI_MARKET_AUTHORITY_SECRET, then Redeploy." });
  } else {
    try {
      const kp = loadAuthorityKeypair(env.GOALFI_MARKET_AUTHORITY_SECRET);
      const addr = kp.publicKey.toBase58();
      if (cfgOk) {
        try {
          const sol = (await withTimeout(makeConnection(chainConfigFromEnv(env)).getBalance(kp.publicKey))) / 1e9;
          checks.push(
            // Creator-paid setup: the key only pays settlement fees (tiny), so far less SOL is needed.
            sol >= (services().creatorPaysMarketSetup ? 0.02 : 0.5)
              ? { area: "Market key", status: "ok", detail: `${addr} has ${sol.toFixed(3)} SOL${services().creatorPaysMarketSetup ? " (creators pay market setup; this only pays settlement fees)" : ""}` }
              : { area: "Market key", status: sol > (services().creatorPaysMarketSetup ? 0.005 : 0.05) ? "warn" : "error", detail: `${addr} has only ${sol.toFixed(3)} SOL; ${services().creatorPaysMarketSetup ? "settling markets needs a little SOL for fees" : "creating markets costs SOL for account rent"}`, fix: (env.GOALFI_CLUSTER ?? "devnet").trim() === "mainnet-beta" ? `Send real SOL to ${addr} (0.5 SOL covers many markets).` : `Get free devnet SOL for ${addr} at https://faucet.solana.com` },
          );
        } catch (e) {
          checks.push({ area: "Market key", status: "warn", detail: `${addr}: couldn't read balance (${(e as Error).message})`, fix: "If this persists, the Solana RPC may be down or rate-limited." });
        }
      } else checks.push({ area: "Market key", status: "ok", detail: addr });
    } catch (e) {
      checks.push({ area: "Market key", status: "error", detail: (e as Error).message, fix: "GOALFI_MARKET_AUTHORITY_SECRET must be the private key exported from Phantom (a long string of letters and numbers), pasted with no spaces." });
    }
  }
  if (!services().gateway && env.GOALFI_MARKET_AUTHORITY_SECRET)
    checks.push({ area: "Markets", status: "error", detail: "Market features are disabled because the chain settings above have a problem.", fix: "Fix the errors above, then Redeploy." });

  // ── Evidence storage ──
  const driver = env.STORAGE_DRIVER ?? "local";
  if (driver === "supabase") {
    const missing = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].filter((k) => !env[k]);
    checks.push(missing.length
      ? { area: "Evidence storage", status: "error", detail: `Missing ${missing.join(", ")}`, fix: "Add them from Supabase → Project Settings → API Keys (use the secret key), then Redeploy." }
      : { area: "Evidence storage", status: "ok", detail: `Supabase bucket “${env.SUPABASE_BUCKET ?? "evidence"}”` });
    if (env.SUPABASE_SERVICE_ROLE_KEY?.startsWith("sb_publishable_"))
      checks.push({ area: "Evidence storage", status: "error", detail: "SUPABASE_SERVICE_ROLE_KEY is the publishable key", fix: "Use the secret key (starts with sb_secret_) or the legacy service_role key." });
  } else {
    checks.push(onVercel
      ? { area: "Evidence storage", status: "error", detail: "Using local disk, which doesn't keep files on Vercel", fix: "Set STORAGE_DRIVER=supabase and the Supabase variables, then Redeploy." }
      : { area: "Evidence storage", status: "ok", detail: "Local disk" });
  }

  // ── Telegram ──
  const token = env.TELEGRAM_BOT_TOKEN;
  const widgetName = (env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME ?? "").replace(/^@/, "");
  if (!token) {
    checks.push({ area: "Telegram bot", status: "error", detail: "TELEGRAM_BOT_TOKEN is not set", fix: "Add the token from @BotFather, then Redeploy." });
  } else {
    const api = new Api(token, env.TELEGRAM_API_ROOT ? { apiRoot: env.TELEGRAM_API_ROOT } : undefined);
    try {
      const me = await withTimeout(api.getMe());
      checks.push({ area: "Telegram bot", status: "ok", detail: `@${me.username}` });
      if (!widgetName)
        checks.push({ area: "Telegram login", status: "error", detail: "NEXT_PUBLIC_TELEGRAM_BOT_USERNAME is not set, so the login button can't load", fix: `Set NEXT_PUBLIC_TELEGRAM_BOT_USERNAME=${me.username} (no @), then Redeploy.` });
      else if (widgetName.toLowerCase() !== (me.username ?? "").toLowerCase())
        checks.push({ area: "Telegram login", status: "error", detail: `NEXT_PUBLIC_TELEGRAM_BOT_USERNAME is “${widgetName}” but the token belongs to @${me.username}`, fix: `Set NEXT_PUBLIC_TELEGRAM_BOT_USERNAME=${me.username} (no @), then Redeploy.` });
      else
        checks.push({ area: "Telegram login", status: "info", detail: `Login button uses @${me.username}. It only works on the domain set with @BotFather /setdomain.`, fix: `If the login button is missing or says “Bot domain invalid”: in @BotFather send /setdomain, pick @${me.username}, send ${new URL(app.url).host}` });

      if (telegramOnVercel()) {
        const problems = telegramConfigProblems();
        // Configuration problems come first; the connection can't be made until they're fixed.
        const info = problems.length ? null : await withTimeout(api.getWebhookInfo());
        if (!info) checks.push({ area: "Telegram connection", status: "error", detail: problems.join("; "), fix: "Fix this in Vercel → Settings → Environment Variables, then Deployments → ⋯ → Redeploy. Telegram connects automatically within a minute after that." });
        else {
        const expected = new URL("/api/telegram/webhook", app.url).toString();
        if (!info.url)
          checks.push({ area: "Telegram connection", status: "error", detail: "Telegram isn't connected to this site yet", fix: "The scheduler connects it automatically each minute. Check the Scheduler row below." });
        else if (info.url !== expected)
          checks.push({ area: "Telegram connection", status: "warn", detail: `Telegram sends messages to ${info.url}, expected ${expected}`, fix: "Will be corrected automatically on the next scheduler run if this site's address is right." });
        else if (info.last_error_message && (info.last_error_date ?? 0) * 1000 > Date.now() - 30 * 60_000)
          checks.push({ area: "Telegram connection", status: "error", detail: `Telegram reports: ${info.last_error_message}`, fix: /401/.test(info.last_error_message) ? "TELEGRAM_WEBHOOK_SECRET changed: the next scheduler run re-connects automatically." : "Check the Vercel logs for /api/telegram/webhook." });
        else checks.push({ area: "Telegram connection", status: "ok", detail: `Connected (${info.pending_update_count} messages waiting)` });
        }
      } else {
        checks.push({ area: "Telegram connection", status: "info", detail: "TELEGRAM_RUN_ON_VERCEL is not set: a separate bot process (Railway) must be running", fix: "For the free setup, set TELEGRAM_RUN_ON_VERCEL=1, TELEGRAM_WEBHOOK_SECRET and CRON_SECRET, then Redeploy." });
      }
    } catch (e) {
      checks.push({ area: "Telegram bot", status: "error", detail: `Telegram rejected the token or is unreachable (${(e as Error).message})`, fix: "Copy the token again from @BotFather into TELEGRAM_BOT_TOKEN, then Redeploy." });
    }
  }

  // ── Connected accounts ──
  {
    const base = app.url.replace(/\/$/, "");
    const key = (env.ACCOUNT_TOKEN_KEY ?? "").trim();
    if (!key)
      checks.push({ area: "Connected accounts", status: "info", detail: "Off: ACCOUNT_TOKEN_KEY isn't set, so Google Health, GitHub and Lichess can't be connected (optional). Community member challenges still work.", fix: "Add ACCOUNT_TOKEN_KEY (32+ random letters and numbers), then Redeploy. That alone turns on Lichess. See docs/DEPLOYMENT.md step 10." });
    else if (key.length < 32)
      checks.push({ area: "Connected accounts", status: "error", detail: "ACCOUNT_TOKEN_KEY is too short", fix: "Use at least 32 random characters. Changing it later disconnects everyone." });
    else {
      checks.push({ area: "Lichess", status: "ok", detail: `On (no setup needed). Sign-in returns to ${base}/api/accounts/lichess/callback` });
      const pair = (area: string, id: string, secret: string, path: string, how: string) => {
        const have = [id, secret].filter((k) => env[k]?.trim());
        checks.push(
          have.length === 2 ? { area, status: "ok", detail: `On. Redirect URI: ${base}${path}` }
          : have.length === 1 ? { area, status: "error", detail: `Missing ${[id, secret].find((k) => !env[k]?.trim())}`, fix: "Add the missing variable, then Redeploy." }
          : { area, status: "info", detail: `Off (optional). ${how}`, fix: `Register the redirect URI ${base}${path}, then add ${id} and ${secret}.` },
        );
      };
      pair("Google Health", "GOOGLE_HEALTH_CLIENT_ID", "GOOGLE_HEALTH_CLIENT_SECRET", "/api/accounts/google/callback", "Needs a Google Cloud OAuth client (step 10).");
      pair("Withings", "WITHINGS_CLIENT_ID", "WITHINGS_CLIENT_SECRET", "/api/accounts/withings/callback", "Needs a Withings developer app (step 10d).");
      pair("Oura", "OURA_CLIENT_ID", "OURA_CLIENT_SECRET", "/api/accounts/oura/callback", "Needs an Oura API application (step 10e).");
      pair("GitHub", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "/api/accounts/github/callback", "Needs a GitHub OAuth app (step 10).");
    }
  }

  // ── Scheduler ──
  const hb = await prisma.platformSetting.findUnique({ where: { key: "scheduler.lastRun" } }).catch(() => null);
  const at = hb ? new Date((hb.value as { at: string }).at) : null;
  const mins = at ? (Date.now() - at.getTime()) / 60_000 : Infinity;
  const cronProblem = secretProblem("CRON_SECRET", env.CRON_SECRET);
  if (cronProblem && telegramOnVercel())
    checks.push({ area: "Scheduler", status: "error", detail: cronProblem, fix: "Fix CRON_SECRET in Vercel, Redeploy, and use the same value in cron-job.org's Authorization header (Bearer …)." });
  checks.push(
    !at
      ? { area: "Scheduler", status: "error", detail: "Has never run", fix: `cron-job.org should call ${app.url}/api/cron/tick every minute with header Authorization: Bearer <CRON_SECRET>. If its history shows 401, the header value doesn't match CRON_SECRET.` }
      : mins > 5
        ? { area: "Scheduler", status: "warn", detail: `Last ran ${Math.round(mins)} minutes ago`, fix: "Check the cron-job.org job is enabled and its history shows 200." }
        : { area: "Scheduler", status: "ok", detail: `Last ran ${mins < 1 ? "under a minute" : `${Math.round(mins)} min`} ago` },
  );
  // ── Launch readiness (see docs/MAINNET_READINESS.md) ──
  {
    const host = new URL(app.url).host;
    checks.push(host.endsWith(".vercel.app")
      ? { area: "Launch: domain", status: "info", detail: `Running on ${host}`, fix: "Before launch, connect your own domain (needed for Google sign-in verification and user trust)." }
      : { area: "Launch: domain", status: "ok", detail: host });
    const trust = (env.TRUST_MIN_ACCOUNT_DAYS ?? "").trim();
    checks.push(trust === "0"
      ? { area: "Launch: new-account rule", status: "warn", detail: "TRUST_MIN_ACCOUNT_DAYS is 0, so brand-new accounts can join challenges with markets", fix: "Delete TRUST_MIN_ACCOUNT_DAYS in Vercel (default 7 days) once testing is done, then Redeploy." }
      : { area: "Launch: new-account rule", status: "ok", detail: `Accounts must be ${trust || "7"} day(s) old to join challenges with a market` });
    checks.push(env.GOALFI_CONTACT_EMAIL?.trim()
      ? { area: "Launch: support contact", status: "ok", detail: env.GOALFI_CONTACT_EMAIL.trim() }
      : { area: "Launch: support contact", status: "warn", detail: "GOALFI_CONTACT_EMAIL isn't set, so /privacy and /terms show no contact address", fix: "Add GOALFI_CONTACT_EMAIL in Vercel, then Redeploy." });
    const cluster = (env.GOALFI_CLUSTER ?? "devnet").trim();
    checks.push(cluster === "mainnet-beta"
      ? { area: "Launch: network", status: "warn", detail: "Mainnet: real USDC. Trades and settlements move real money.", fix: "Keep the beta small and invite-only until you have legal advice for your users' countries (docs/MAINNET_READINESS.md). Keep the market key's SOL topped up, and use the Emergency stop if anything looks wrong." }
      : { area: "Launch: network", status: "info", detail: "Devnet with test tokens (no real money)", fix: "Mainnet needs the legal, key-management and security work listed in docs/MAINNET_READINESS.md." });

    const alerts = alertConfigFromEnv(env);
    checks.push(alerts.email
      ? { area: "Launch: email alerts", status: "ok", detail: `Problems are emailed to ${alerts.email.to.join(", ")} (from ${alerts.email.from})` }
      : { area: "Launch: email alerts", status: "warn", detail: "Alerts only appear in GoalFi notifications (and Telegram, if you linked it)", fix: "Create a free account at resend.com, make an API key, and add RESEND_API_KEY and GOALFI_ALERT_EMAIL (your email) in Vercel, then Redeploy. See the deployment guide, step 11." });
    checks.push({ area: "Launch: uptime monitor", status: "info", detail: `${app.url}/api/health answers 503 when the scheduler stops or the database is down`, fix: `Add a free monitor (UptimeRobot or Better Stack) for ${app.url}/api/health so you get an email when it fails. See the deployment guide, step 11.` });
    const devices = await prisma.pushSubscription.count().catch(() => 0);
    checks.push({ area: "Phone & desktop alerts", status: "ok", detail: `${env.VAPID_PUBLIC_KEY?.trim() ? "Using VAPID keys from Vercel" : "Keys created automatically and kept in the database"}; ${devices} device${devices === 1 ? "" : "s"} signed up. People turn them on in Notifications.` });
    const threshold = services().overrideApprovalUsdc;
    const admins = await prisma.user.count({ where: { role: "PLATFORM_ADMIN", deletedAt: null } }).catch(() => 0);
    checks.push(threshold === null
      ? { area: "Launch: second admin", status: "warn", detail: "GOALFI_OVERRIDE_APPROVAL_USDC is off: one admin can override any result alone", fix: "Delete GOALFI_OVERRIDE_APPROVAL_USDC in Vercel (default: overrides of markets with 100+ USDC need a second admin), then Redeploy." }
      : admins < 2
        ? { area: "Launch: second admin", status: "warn", detail: `Overrides of markets holding ${threshold ?? DEFAULT_OVERRIDE_APPROVAL_USDC}+ USDC need a second platform admin, and you have ${admins}`, fix: "Make a trusted person a platform admin (deployment guide, step 8). Until then such overrides wait in Admin and can't be approved." }
        : { area: "Launch: second admin", status: "ok", detail: `${admins} platform admins; overrides of markets holding ${threshold ?? DEFAULT_OVERRIDE_APPROVAL_USDC}+ USDC need two of them` });
  }

  const stop = await emergencyState(services()).catch(() => null);
  if (stop) checks.unshift({ area: "Emergency stop", status: "error", detail: `ON since ${stop.at} (by @${stop.byUsername}): ${stop.reason}`, fix: "Turn it off in the Emergency stop card above once the problem is fixed." });

  return checks;
}
