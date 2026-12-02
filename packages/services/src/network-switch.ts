import { link, type ServiceContext } from "./context";
import { notify } from "./notifications";
import { audit } from "./audit";
import { alertConfigFromEnv, sendAdminAlert, type AlertConfig } from "./alerts";

const NAME = { DEVNET: "devnet", MAINNET: "mainnet" } as const;

/** A market belongs to the network this server trades on (always true when no market key is set). */
export function onActiveNetwork(ctx: ServiceContext, m: { cluster: "DEVNET" | "MAINNET" }): boolean {
  return !ctx.gateway || m.cluster === ctx.gateway.cluster;
}

/**
 * After switching networks (devnet → mainnet), markets from the old network can't be traded, settled
 * or claimed through this server any more. Close them once, cleanly:
 * - the market is marked failed with a plain explanation (its challenge carries on and settles from evidence);
 * - challenges still waiting for their market to be funded are cancelled;
 * - a challenge caught mid-settlement goes back to review so it can settle without the market;
 * - unconfirmed trades on those markets stop being checked;
 * - hosts are told, and admins get one summary alert.
 * Idempotent: does nothing once there's nothing left to close. Run by the scheduler.
 */
export async function retireOtherNetworkMarkets(ctx: ServiceContext, alerts: AlertConfig = alertConfigFromEnv()): Promise<number> {
  const gw = ctx.gateway;
  if (!gw) return 0;
  const stale = await ctx.db.market.findMany({
    where: { cluster: { not: gw.cluster }, status: { notIn: ["RESOLVED", "FAILED"] } },
    include: { challenge: { select: { id: true, title: true, slug: true, status: true, creatorId: true } } },
  });
  if (stale.length === 0) return 0;
  const now = NAME[gw.cluster];
  for (const m of stale) {
    const old = NAME[m.cluster];
    const c = m.challenge;
    await ctx.db.market.update({
      where: { id: m.id },
      data: { status: "FAILED", lastError: `Test market on Solana ${old}: closed when GoalFi moved to ${now}. The challenge settles from its evidence.` },
    });
    await ctx.db.transaction.updateMany({ where: { marketId: m.id, status: "PENDING" }, data: { status: "FAILED", error: `Closed ${old} test market` } });
    let message: string;
    if (c.status === "PENDING_MARKET") {
      await ctx.db.challenge.update({ where: { id: c.id }, data: { status: "CANCELLED", suspendedReason: `Its market was set up on Solana ${old}, and GoalFi has moved to ${now}` } });
      message = `“${c.title}” was cancelled: its market was set up on Solana ${old}, and GoalFi has moved to ${now}. Create it again to launch it with a ${now} market.`;
    } else {
      if (c.status === "RESOLVING") await ctx.db.challenge.update({ where: { id: c.id }, data: { status: "IN_REVIEW" } });
      message = `“${c.title}”: its ${old} test market was closed because GoalFi moved to ${now}. The challenge itself carries on and is settled from its evidence as usual.`;
    }
    await notify(ctx.db, [c.creatorId], { type: "MARKET_UPDATE", message, link: link(ctx, `/challenges/${c.slug}`), dedupKey: `NETWORK_SWITCH:${m.id}` });
    await audit(ctx.db, null, "market.retired_network_switch", "Market", m.id, { from: m.cluster, to: gw.cluster, challengeStatus: c.status });
  }
  await sendAdminAlert(ctx, alerts, {
    key: `NETWORK_SWITCH:${gw.cluster}:${stale.map((m) => m.id).sort().join(",").slice(0, 200)}`,
    subject: `moved to ${now}`,
    message: `GoalFi is now on ${now}. ${stale.length} unfinished ${NAME[stale[0]!.cluster]} test market${stale.length === 1 ? " was" : "s were"} closed; their challenges continue and settle from evidence.`,
  });
  return stale.length;
}
