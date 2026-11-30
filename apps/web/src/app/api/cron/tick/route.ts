import { timingSafeEqual } from "node:crypto";
import { accountsTick, alertConfigFromEnv, alertsTick, chainTick, lifecycleTick, pushTick, weeklyIdeasTick } from "@goalfi/services";
import { HttpError } from "@/lib/server/auth";
import { json, route } from "@/lib/server/api";
import { services } from "@/lib/server/services";
import { telegramOnVercel, telegramTick } from "@/lib/server/telegram";
import { accountsConfig } from "@/lib/server/accounts";

export const maxDuration = 60;

/**
 * Scheduler endpoint for hosts without a persistent worker: call it every minute from Vercel Cron
 * (Pro) or a free external scheduler such as cron-job.org, with `Authorization: Bearer <CRON_SECRET>`.
 * All work is idempotent, so overlapping calls are safe.
 */
export const GET = route(async (req) => {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!secret || got.length !== secret.length || !timingSafeEqual(Buffer.from(got), Buffer.from(secret))) throw new HttpError(401, "Unauthorized");
  const ctx = services();
  const step = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      console.error("[cron]", e);
      return { error: (e as Error).message.slice(0, 300) };
    }
  };
  return json({
    // Connected accounts first, so freshly synced data is in place before auto-settlement looks at it.
    // (Community member counts work even without ACCOUNT_TOKEN_KEY.)
    accounts: await step(() => accountsTick(ctx, accountsConfig())),
    ideas: await step(() => weeklyIdeasTick(ctx, accountsConfig())),
    lifecycle: await step(() => lifecycleTick(ctx)),
    chain: await step(() => chainTick(ctx)),
    telegram: telegramOnVercel() ? await step(() => telegramTick()) : "disabled (TELEGRAM_RUN_ON_VERCEL not set)",
    // Last, so it sees this run's failures.
    alerts: await step(() => alertsTick(ctx, alertConfigFromEnv())),
    // Push everything created above (and since the last run) to phones and browsers.
    push: await step(() => pushTick(ctx)),
  });
});
