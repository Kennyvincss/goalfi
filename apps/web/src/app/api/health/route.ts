import { prisma } from "@goalfi/db";
import { emergencyState } from "@goalfi/services";
import { services } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Scheduler runs every minute; after this long without a run something is wrong. */
const STALE_MINUTES = 10;

/**
 * Public health check for an uptime monitor (e.g. UptimeRobot or Better Stack, both free): returns 200
 * when the database answers and the scheduler ran recently, 503 otherwise, so the monitor emails you.
 */
export async function GET() {
  try {
    const hb = await prisma.platformSetting.findUnique({ where: { key: "scheduler.lastRun" } });
    const at = hb ? new Date((hb.value as { at: string }).at) : null;
    const minutes = at ? Math.round((Date.now() - at.getTime()) / 60_000) : null;
    const schedulerOk = minutes !== null && minutes <= STALE_MINUTES;
    const paused = !!(await emergencyState(services()));
    return Response.json(
      { ok: schedulerOk, database: "ok", scheduler: schedulerOk ? "ok" : minutes === null ? "never ran" : `last ran ${minutes} min ago`, emergencyStop: paused },
      { status: schedulerOk ? 200 : 503, headers: { "cache-control": "no-store" } },
    );
  } catch {
    return Response.json({ ok: false, database: "unreachable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
