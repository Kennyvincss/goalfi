import { z } from "zod";
import type { Actor, ServiceContext } from "./context";
import { forbidden, invalid, ServiceError } from "./errors";
import { audit } from "./audit";
import { alertConfigFromEnv, sendAdminAlert, type AlertConfig } from "./alerts";

/**
 * Emergency stop: one switch for platform admins that pauses everything GoalFi does with money:
 * trading and funding on GoalFi's screens, creating new markets, and settling markets (manual and
 * automatic). Claiming winnings from markets that are already resolved stays open. The pm-AMM
 * program itself is public, so trades sent directly to it can't be stopped.
 */
export const EMERGENCY_KEY = "emergency.stop";

export interface EmergencyState {
  paused: true;
  reason: string;
  at: string;
  byUsername: string;
}

export async function emergencyState(ctx: ServiceContext): Promise<EmergencyState | null> {
  const row = await ctx.db.platformSetting.findUnique({ where: { key: EMERGENCY_KEY } });
  const v = row?.value as Partial<EmergencyState> | null | undefined;
  return v?.paused ? (v as EmergencyState) : null;
}

/** Throw 503 while the emergency stop is on. `what` reads like "Creating markets". */
export async function assertNotPaused(ctx: ServiceContext, what: string) {
  const s = await emergencyState(ctx);
  if (s) throw new ServiceError(503, `${what} is paused: GoalFi is in emergency stop (${s.reason}).`);
}

const StopSchema = z.discriminatedUnion("paused", [
  z.object({ paused: z.literal(true), reason: z.string().trim().min(5, "Say briefly why (at least 5 characters)").max(300) }),
  z.object({ paused: z.literal(false) }),
]);

export async function setEmergencyStop(ctx: ServiceContext, actor: Actor, raw: unknown, alerts: AlertConfig = alertConfigFromEnv()) {
  if (actor.role !== "PLATFORM_ADMIN") throw forbidden("Only platform admins can use the emergency stop");
  const p = StopSchema.safeParse(raw);
  if (!p.success) throw invalid("Validation failed", z.flattenError(p.error).fieldErrors);
  const before = await emergencyState(ctx);
  const value = p.data.paused ? { paused: true, reason: p.data.reason, at: ctx.now().toISOString(), byUsername: actor.username } : { paused: false, at: ctx.now().toISOString(), byUsername: actor.username };
  await ctx.db.platformSetting.upsert({ where: { key: EMERGENCY_KEY }, update: { value }, create: { key: EMERGENCY_KEY, value } });
  if (!!before === p.data.paused) return emergencyState(ctx); // no change
  await audit(ctx.db, actor.id, p.data.paused ? "platform.emergency_stop" : "platform.emergency_resume", "Platform", EMERGENCY_KEY, value);
  await sendAdminAlert(ctx, alerts, p.data.paused
    ? { key: `EMERGENCY_STOP:${value.at}`, subject: "emergency stop ON", message: `@${actor.username} turned on the emergency stop: ${p.data.reason}. Trading, new markets and settlements are paused.`, except: actor.id }
    : { key: `EMERGENCY_RESUME:${value.at}`, subject: "emergency stop off", message: `@${actor.username} turned off the emergency stop. GoalFi is running normally again.`, except: actor.id });
  return emergencyState(ctx);
}
