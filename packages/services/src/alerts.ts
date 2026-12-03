import { link, type ServiceContext } from "./context";
import { notify } from "./notifications";
import type { Fetch } from "./accounts/http";
import { plainChainError } from "./chain-errors";

/**
 * Alerts for platform admins: an in-app notification (which the Telegram bot also delivers to admins
 * who linked Telegram) and, when configured, an email through Resend (https://resend.com/docs/api-reference/emails/send-email).
 */
export interface AlertConfig {
  email: { apiKey: string; to: string[]; from: string } | null;
}

export function alertConfigFromEnv(env: Record<string, string | undefined> = process.env): AlertConfig {
  const apiKey = env.RESEND_API_KEY?.trim();
  const to = (env.GOALFI_ALERT_EMAIL ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!apiKey || to.length === 0) return { email: null };
  // Without a verified domain, Resend only sends from onboarding@resend.dev to the Resend account's own address.
  return { email: { apiKey, to, from: env.GOALFI_ALERT_FROM?.trim() || "GoalFi alerts <onboarding@resend.dev>" } };
}

export async function sendEmail(cfg: NonNullable<AlertConfig["email"]>, subject: string, text: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: cfg.from, to: cfg.to, subject, text }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return true;
}

export async function platformAdminIds(ctx: ServiceContext): Promise<string[]> {
  const admins = await ctx.db.user.findMany({ where: { role: "PLATFORM_ADMIN", deletedAt: null }, select: { id: true } });
  return admins.map((a) => a.id);
}

/**
 * Alert every platform admin once per `key`. Returns true when the alert is new (then it is also emailed).
 * `except` skips one admin (e.g. the one who caused it) for in-app delivery; the email still goes out.
 */
export async function sendAdminAlert(
  ctx: ServiceContext,
  cfg: AlertConfig,
  a: { key: string; subject: string; message: string; path?: string; except?: string },
  fetchImpl: Fetch = fetch,
): Promise<boolean> {
  const ids = (await platformAdminIds(ctx)).filter((id) => id !== a.except);
  const url = link(ctx, a.path ?? "/admin");
  const created = await notify(ctx.db, ids, { type: "ADMIN_ALERT", message: `🚨 ${a.message}`, link: url, dedupKey: `ALERT:${a.key}` });
  // Email dedup: the notification rows are the record. With nobody to notify in-app, use a marker setting.
  let fresh = created > 0;
  if (ids.length === 0) {
    const marker = `alert.sent:${a.key}`;
    fresh = !(await ctx.db.platformSetting.findUnique({ where: { key: marker } }));
    if (fresh) await ctx.db.platformSetting.create({ data: { key: marker, value: { at: ctx.now().toISOString() } } }).catch(() => (fresh = false));
  }
  if (fresh && cfg.email)
    await sendEmail(cfg.email, `GoalFi: ${a.subject}`, `${a.message}\n\n${url}`, fetchImpl).catch((e) => console.error("[alerts] email failed:", (e as Error).message));
  return fresh;
}

const HOUR = 3_600_000;
/** Below this much SOL the market key can't pay for new markets and resolutions for long. */
export const LOW_SOL_LAMPORTS = 100_000_000; // 0.1 SOL

/** Look for problems that need a person, and alert admins once per problem. Run by the scheduler. */
export async function alertsTick(ctx: ServiceContext, cfg: AlertConfig, fetchImpl: Fetch = fetch) {
  const now = ctx.now();
  const day = now.toISOString().slice(0, 10);
  const out = { sent: 0 };
  const send = async (a: Parameters<typeof sendAdminAlert>[2]) => {
    if (await sendAdminAlert(ctx, cfg, a, fetchImpl)) out.sent++;
  };

  // Automatic settlement failed (e.g. the on-chain resolution was rejected).
  const failed = await ctx.db.auditLog.findMany({
    where: { action: "challenge.auto_resolve_failed", createdAt: { gte: new Date(now.getTime() - 2 * HOUR) } },
    orderBy: { createdAt: "desc" },
  });
  for (const id of new Set(failed.map((f) => f.entityId))) {
    const c = await ctx.db.challenge.findUnique({ where: { id }, select: { title: true, slug: true, status: true } });
    if (!c || c.status === "RESOLVED") continue;
    const err = plainChainError((failed.find((f) => f.entityId === id)?.metadata as { error?: string } | null)?.error ?? "unknown error", ctx.gateway?.authority);
    await send({ key: `AUTO_SETTLE_FAILED:${id}:${day}`, subject: "automatic settlement failed", message: `Automatic settlement failed for “${c.title}”: ${err}`, path: `/challenges/${c.slug}` });
  }

  // A resolution was sent on-chain but hasn't been confirmed for 30+ minutes.
  const stuck = await ctx.db.market.findMany({
    where: { status: "RESOLVING", updatedAt: { lt: new Date(now.getTime() - 0.5 * HOUR) }, ...(ctx.gateway ? { cluster: ctx.gateway.cluster } : {}) },
    select: { id: true, lastError: true, challenge: { select: { title: true, slug: true } } },
  });
  for (const m of stuck)
    await send({ key: `STUCK_RESOLVING:${m.id}`, subject: "market stuck resolving", message: `The market for “${m.challenge.title}” has been resolving for over 30 minutes${m.lastError ? `: ${plainChainError(m.lastError, ctx.gateway?.authority)}` : ". Check the transaction on Solscan."}`, path: `/challenges/${m.challenge.slug}` });

  // Creating a market on-chain failed and nobody retried successfully.
  const notCreated = await ctx.db.market.findMany({
    where: { status: "CREATING", lastError: { not: null }, ...(ctx.gateway ? { cluster: ctx.gateway.cluster } : {}) },
    select: { id: true, lastError: true, challenge: { select: { title: true, slug: true } } },
  });
  for (const m of notCreated)
    await send({ key: `MARKET_CREATE_FAILED:${m.id}`, subject: "market creation failed", message: `Creating the market for “${m.challenge.title}” failed: ${plainChainError(m.lastError!, ctx.gateway?.authority)}`, path: `/challenges/${m.challenge.slug}` });

  // The market key is running out of SOL.
  if (ctx.gateway?.authorityLamports) {
    const lamports = await ctx.gateway.authorityLamports().catch(() => null);
    if (lamports !== null && lamports < LOW_SOL_LAMPORTS)
      await send({ key: `LOW_SOL:${day}`, subject: "market key low on SOL", message: `The market key ${ctx.gateway.authority} has only ${(lamports / 1e9).toFixed(3)} SOL. New markets and settlements will fail when it runs out.` });
  }
  return out;
}
