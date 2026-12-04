import { onchainMarketName, publishedStatus, stakeCloseTime, PM_AMM_LIMITS, type MarketConfig } from "@goalfi/core";
import type { Market } from "@goalfi/db";
import { audit } from "./audit";
import { afterPublish } from "./challenges";
import { plainChainError } from "./chain-errors";
import { link, type Actor, type ServiceContext } from "./context";
import { conflict, invalid, notFound, ServiceError } from "./errors";
import type { OnchainStakePool } from "./gateway";
import { tradeRestrictions } from "./integrity";
import { notify } from "./notifications";
import { assertNotPaused } from "./safety";

/**
 * Stake pools (market type BET_VAULT). Instead of the creator funding the market, people stake YES or
 * NO into a pot while staking is open. When it closes, GoalFi launches the pot's market at the odds the
 * stakes imply, and part of the pot becomes the market's liquidity so anyone can trade it. After the
 * result, the winning stakers split the pot (never less than they staked). If one side gets no stakes,
 * the market can't launch and everyone takes their stake back.
 *
 * Lifecycle (Market.status): CREATING → FUNDING (staking open, challenge public) → OPEN (launched)
 * → CLOSED → RESOLVING → RESOLVED (+ stakeSettledAt once winners can claim). FAILED = never launched (refunds).
 */

type StakeConfig = Extract<MarketConfig, { type: "BET_VAULT" }>;
type ChallengeRef = { id: string; creatorId: string; title: string; slug: string; startDate: Date; endDate: Date; marketQuestion: string | null };

/** Create the market row for a confirmed challenge (intent first; nothing sent yet). */
export async function createStakePoolRow(ctx: ServiceContext, c: ChallengeRef, config: StakeConfig) {
  const gw = ctx.gateway;
  if (!gw) throw new ServiceError(503, "Market creation is not configured on this server");
  const now = ctx.now();
  const close = stakeCloseTime(now, c.endDate, config.stakeHours);
  if (!close) throw invalid("The challenge ends too soon for a stake pool. Staking needs at least a minute, and the market at least 5 minutes after it.");
  if ((c.endDate.getTime() - close.getTime()) / 1000 > PM_AMM_LIMITS.MARKET_MAX_SECS)
    throw invalid("A stake pool's market can run at most 30 days after staking closes. Stake for longer, or shorten the challenge.");
  const onchainId = gw.newOnchainId();
  const address = gw.stakePoolAddressFor(onchainId);
  const { challenge, market } = await ctx.db.$transaction(async (tx) => {
    const challenge = await tx.challenge.update({ where: { id: c.id, status: "DRAFT" }, data: { status: "PENDING_MARKET", rulesConfirmedAt: now } });
    const market = await tx.market.create({
      data: {
        challengeId: c.id,
        cluster: gw.cluster,
        programId: gw.programId,
        collateralMint: gw.collateralMint,
        marketType: "BET_VAULT",
        onchainId: onchainId.toString(),
        vaultAddress: address,
        // The pool account becomes the launched market's authority (it resolves it and collects the creator fee).
        authority: address,
        initialPriceBps: 0,
        endTs: c.endDate,
        stakeCloseTs: close,
        stakeLpBps: 5000,
        status: "CREATING",
      },
    });
    return { challenge, market };
  });
  return { challenge, market };
}

/** The stake window is measured from when the pool is actually created, so recompute it now. */
async function freshCloseTime(ctx: ServiceContext, m: Market, c: ChallengeRef & { marketConfig?: unknown }) {
  const hours = (c.marketConfig as StakeConfig | null)?.stakeHours ?? 24;
  const close = stakeCloseTime(ctx.now(), m.endTs, hours);
  if (!close) throw conflict("The challenge ends too soon to open a stake pool now.");
  if (close.getTime() !== m.stakeCloseTs?.getTime()) await ctx.db.market.update({ where: { id: m.id }, data: { stakeCloseTs: close } });
  return close;
}

/** GoalFi's key creates the pool (servers that pay for markets themselves). Idempotent. */
export async function createStakePoolOnchain(ctx: ServiceContext, marketId: string) {
  const gw = ctx.gateway;
  if (!gw) throw new ServiceError(503, "Market creation is not configured on this server");
  const m = await ctx.db.market.findUnique({ where: { id: marketId }, include: { challenge: true } });
  if (!m) throw notFound("Market not found");
  if (m.status !== "CREATING") return m;
  await assertNotPaused(ctx, "Creating markets");
  const close = await freshCloseTime(ctx, m, m.challenge);
  try {
    const res = await gw.createStakePool(
      { onchainId: BigInt(m.onchainId), name: onchainMarketName(m.challenge.marketQuestion ?? m.challenge.title), commitEnd: close, marketEnd: m.endTs },
      async (signature) => { await ctx.db.market.update({ where: { id: m.id }, data: { creationSignature: signature } }); },
    );
    return markStakePoolCreated(ctx, m, res.signature, null);
  } catch (err) {
    const msg = plainChainError((err as Error).message, gw.authority);
    await ctx.db.market.update({ where: { id: m.id }, data: { lastError: msg } });
    throw new ServiceError(502, `Creating the stake pool on Solana failed: ${msg} You can retry.`);
  }
}

/** Creator-paid: a transaction the creator's wallet signs to create the pool (and cover launching it later). */
export async function prepareStakePool(ctx: ServiceContext, m: Market & { challenge: ChallengeRef & { marketConfig?: unknown } }, payer: string) {
  const gw = ctx.gateway!;
  if (!gw.prepareCreatorPaidStakePool) throw new ServiceError(503, "This server creates markets itself");
  const close = await freshCloseTime(ctx, m, m.challenge);
  return gw.prepareCreatorPaidStakePool({ onchainId: BigInt(m.onchainId), name: onchainMarketName(m.challenge.marketQuestion ?? m.challenge.title), commitEnd: close, marketEnd: m.endTs, payer });
}

/** The pool exists on Solana: staking is open and the challenge goes public. Idempotent. */
export async function markStakePoolCreated(ctx: ServiceContext, m: Market & { challenge: { creatorId: string; title: string; slug: string } }, signature: string | null, payerId: string | null) {
  const gw = ctx.gateway!;
  const pool = await gw.fetchStakePool(m.vaultAddress!).catch(() => null);
  const updated = await ctx.db.market.update({
    where: { id: m.id },
    data: {
      status: "FUNDING", lastError: null, ...(signature ? { creationSignature: signature } : {}),
      // The program fixes both times when the pool is created; keep GoalFi's copy exact.
      ...(pool ? { stakeCloseTs: new Date(pool.commitEndTs * 1000), endTs: new Date(pool.marketEndTs * 1000) } : {}),
    },
  });
  const sig = signature ?? updated.creationSignature;
  if (sig)
    await ctx.db.transaction.upsert({
      where: { signature: sig },
      update: { status: "CONFIRMED", confirmedAt: ctx.now() },
      create: { signature: sig, kind: "CREATE_MARKET", marketId: m.id, userId: payerId, status: "CONFIRMED", confirmedAt: ctx.now() },
    });
  const c = await ctx.db.challenge.findUniqueOrThrow({ where: { id: m.challengeId } });
  const pub = await ctx.db.challenge.updateMany({ where: { id: c.id, status: "PENDING_MARKET" }, data: { status: publishedStatus(c.startDate, ctx.now()) } });
  if (pub.count === 1) await afterPublish(ctx, c.id);
  await notify(ctx.db, [m.challenge.creatorId], {
    type: "MARKET_UPDATE",
    message: `Your stake pool for “${m.challenge.title}” is open. Share the challenge: people stake YES or NO until ${fmt(updated.stakeCloseTs)}.`,
    link: link(ctx, `/challenges/${m.challenge.slug}`),
    dedupKey: `POOL_OPEN:${m.id}`,
  });
  return updated;
}

const fmt = (d: Date | null) => (d ? d.toUTCString().replace(/:\d\d GMT$/, " UTC") : "staking closes");

/** Copy the on-chain stake totals into GoalFi's cache. */
async function cacheTotals(ctx: ServiceContext, marketId: string, pool: OnchainStakePool) {
  await ctx.db.market.update({ where: { id: marketId }, data: { stakeYes: pool.yesTotal, stakeNo: pool.noTotal } });
}

function launchBlocker(p: OnchainStakePool): string | null {
  if (p.yesTotal === 0n || p.noTotal === 0n) return "nobody staked on one of the sides";
  if (p.yesTotal + p.noTotal < p.minTotal) return "not enough was staked";
  const bps = Number((p.yesTotal * 10_000n) / (p.yesTotal + p.noTotal));
  if (bps < 100 || bps > 9900) return "the stakes were too one-sided";
  return null;
}

/** Users with a confirmed stake on a pool, optionally only one side. */
async function stakerIds(ctx: ServiceContext, marketId: string, outcome?: 1 | 2) {
  const rows = await ctx.db.transaction.findMany({
    where: { marketId, kind: "VAULT_COMMIT", status: "CONFIRMED", userId: { not: null }, ...(outcome ? { outcome } : {}) },
    select: { userId: true }, distinct: ["userId"],
  });
  return rows.map((r) => r.userId!);
}

/**
 * Staking has closed: launch the pool's market, or (if it can't launch) mark it FAILED so everyone
 * takes their stake back. Safe to call repeatedly.
 */
export async function launchOrRefund(ctx: ServiceContext, marketId: string): Promise<"launched" | "refunding" | "waiting" | "error"> {
  const gw = ctx.gateway;
  if (!gw) return "waiting";
  const m = await ctx.db.market.findUnique({ where: { id: marketId }, include: { challenge: { select: { title: true, slug: true, creatorId: true } } } });
  if (!m || m.marketType !== "BET_VAULT" || m.status !== "FUNDING" || !m.vaultAddress) return "waiting";
  const pool = await gw.fetchStakePool(m.vaultAddress).catch(() => null);
  if (!pool) return "waiting";
  await cacheTotals(ctx, m.id, pool);
  const url = link(ctx, `/challenges/${m.challenge.slug}`);

  if (!pool.launched) {
    if (ctx.now().getTime() / 1000 < pool.commitEndTs) return "waiting";
    const blocker = launchBlocker(pool);
    // A pool that closed staking this late can't give its market any time: refund instead.
    const tooLate = ctx.now().getTime() / 1000 > pool.marketEndTs - 60;
    if (blocker || tooLate) {
      const reason = blocker ?? "it couldn't launch before the challenge ended";
      const r = await ctx.db.market.updateMany({ where: { id: m.id, status: "FUNDING" }, data: { status: "FAILED", lastError: `Stake pool didn't launch: ${reason}` } });
      if (r.count === 1) {
        await audit(ctx.db, null, "market.stake_pool_refunding", "Market", m.id, { reason, yes: pool.yesTotal.toString(), no: pool.noTotal.toString() });
        await notify(ctx.db, [...new Set([...(await stakerIds(ctx, m.id)), m.challenge.creatorId])], {
          type: "MARKET_UPDATE",
          message: `The stake pool for “${m.challenge.title}” didn't start a market (${reason}). Stakers can take their stake back in full from the challenge page or Portfolio.`,
          link: url, dedupKey: `POOL_REFUND:${m.id}`,
        });
      }
      return "refunding";
    }
  }

  // Intent first: the launched market's id is recorded before anything is sent.
  let launchId = m.stakeLaunchId;
  if (!launchId) {
    launchId = gw.newOnchainId().toString();
    await ctx.db.market.updateMany({ where: { id: m.id, stakeLaunchId: null }, data: { stakeLaunchId: launchId } });
    launchId = (await ctx.db.market.findUniqueOrThrow({ where: { id: m.id } })).stakeLaunchId!;
  }
  try {
    const res = await gw.launchStakePool({ address: m.vaultAddress, marketOnchainId: BigInt(launchId) }, async () => undefined);
    const after = (await gw.fetchStakePool(m.vaultAddress).catch(() => null)) ?? pool;
    await ctx.db.market.update({
      where: { id: m.id },
      data: {
        status: "OPEN", marketAddress: res.market, initialPriceBps: after.priceBps, endTs: new Date(after.marketEndTs * 1000), lastError: null,
        fundedAmount: after.yesTotal + after.noTotal,
      },
    });
    if (res.signature)
      await ctx.db.transaction.upsert({
        where: { signature: res.signature }, update: {},
        create: { signature: res.signature, kind: "VAULT_LAUNCH", marketId: m.id, status: "CONFIRMED", confirmedAt: ctx.now(), amount: after.yesTotal + after.noTotal },
      });
    const odds = Math.round(after.priceBps / 100);
    await notify(ctx.db, [...new Set([...(await stakerIds(ctx, m.id)), m.challenge.creatorId])], {
      type: "MARKET_UPDATE",
      message: `🚀 The stake pool for “${m.challenge.title}” closed at ${odds}% YES. Its market is live: anyone can now trade it, and your stake is locked in until the result.`,
      link: url, dedupKey: `POOL_LAUNCHED:${m.id}`,
    });
    return "launched";
  } catch (err) {
    const msg = plainChainError((err as Error).message, gw.authority);
    await ctx.db.market.update({ where: { id: m.id }, data: { lastError: `Launching the stake pool's market failed: ${msg}` } });
    console.error("[stake pool launch]", m.id, (err as Error).message);
    return "error";
  }
}

/** Resolved on-chain but not settled yet (e.g. the settle step failed): settle so winners can claim. */
async function settleOne(ctx: ServiceContext, m: Market & { challenge: { title: string; slug: string } }) {
  const gw = ctx.gateway!;
  const pool = await gw.fetchStakePool(m.vaultAddress!).catch(() => null);
  if (!pool?.launched) return false;
  if (!pool.settled && !pool.voided) {
    const market = pool.market ? await gw.fetchMarket(pool.market).catch(() => null) : null;
    if (!market?.resolved) return false;
    await gw.settleStakePool({ address: m.vaultAddress! });
  }
  const r = await ctx.db.market.updateMany({ where: { id: m.id, stakeSettledAt: null }, data: { stakeSettledAt: ctx.now() } });
  if (r.count === 1 && m.winningOutcome) {
    const winners = await stakerIds(ctx, m.id, m.winningOutcome as 1 | 2);
    await notify(ctx.db, winners, {
      type: "WINNINGS_AVAILABLE",
      message: `💰 You staked on the winning side of “${m.challenge.title}”. Collect your share of the pot.`,
      link: link(ctx, `/challenges/${m.challenge.slug}`), dedupKey: `POOL_WON:${m.id}`,
    });
  }
  return r.count === 1;
}

/** Scheduler: keep stake totals fresh, launch pools whose staking closed, settle resolved pools. */
export async function stakePoolTick(ctx: ServiceContext) {
  const gw = ctx.gateway;
  const out = { refreshed: 0, launched: 0, refunding: 0, settled: 0 };
  if (!gw) return out;
  const funding = await ctx.db.market.findMany({ where: { marketType: "BET_VAULT", status: "FUNDING", cluster: gw.cluster }, take: 50, orderBy: { stakeCloseTs: "asc" } });
  for (const m of funding) {
    if (m.stakeCloseTs && m.stakeCloseTs <= ctx.now()) {
      const r = await launchOrRefund(ctx, m.id).catch((e) => { console.error("[stake pool]", e); return "error" as const; });
      if (r === "launched") out.launched++;
      if (r === "refunding") out.refunding++;
    } else {
      const pool = await gw.fetchStakePool(m.vaultAddress!).catch(() => null);
      if (pool) { await cacheTotals(ctx, m.id, pool); out.refreshed++; }
    }
  }
  const unsettled = await ctx.db.market.findMany({
    where: { marketType: "BET_VAULT", status: "RESOLVED", stakeSettledAt: null, marketAddress: { not: null }, cluster: gw.cluster },
    include: { challenge: { select: { title: true, slug: true } } }, take: 20,
  });
  for (const m of unsettled) if (await settleOne(ctx, m).catch((e) => { console.error("[stake settle]", e); return false; })) out.settled++;
  return out;
}

/** Called right after a stake pool's market resolves: settle it at once instead of waiting for the next tick. */
export async function settleAfterResolution(ctx: ServiceContext, marketId: string) {
  const m = await ctx.db.market.findUnique({ where: { id: marketId }, include: { challenge: { select: { title: true, slug: true } } } });
  if (m?.marketType === "BET_VAULT" && m.status === "RESOLVED" && !m.stakeSettledAt) await settleOne(ctx, m).catch((e) => console.error("[stake settle]", e));
}

export interface StakePoolSummary {
  status: Market["status"];
  pool: string;
  collateralMint: string;
  closesAt: string | null;
  marketEndsAt: string;
  yes: number;
  no: number;
  stakers: number;
  lpBps: number;
  launched: boolean;
  market: string | null;
  settled: boolean;
  voided: boolean;
  winningSide: "YES" | "NO" | null;
  payoutPool: number;
  /** The viewer's stake (null when signed out or no wallet). */
  mine: { yes: number; no: number } | null;
  /** Why the viewer can't stake YES / NO here, if they can't. */
  blocked: { yes: string | null; no: string | null };
  error: string | null;
}

const units = (micro: bigint) => Number(micro) / 1_000_000;

/** What the challenge page shows for its stake pool: live totals from the chain (falls back to GoalFi's cache). */
export async function stakePoolSummary(ctx: ServiceContext, actor: Actor | null, challengeId: string): Promise<StakePoolSummary> {
  const m = await ctx.db.market.findUnique({ where: { challengeId } });
  if (!m || m.marketType !== "BET_VAULT" || !m.vaultAddress) throw notFound("This challenge has no stake pool");
  const gw = ctx.gateway;
  const pool = gw && m.status !== "CREATING" ? await gw.fetchStakePool(m.vaultAddress).catch(() => null) : null;
  if (pool && m.status === "FUNDING") await cacheTotals(ctx, m.id, pool).catch(() => undefined);
  let mine: StakePoolSummary["mine"] = null;
  const wallet = actor ? (await ctx.db.user.findUnique({ where: { id: actor.id }, select: { walletAddress: true } }))?.walletAddress : null;
  if (gw && wallet && pool) {
    const s = await gw.readStake({ owner: wallet, pool: m.vaultAddress }).catch(() => null);
    mine = { yes: units(s?.yes ?? 0n), no: units(s?.no ?? 0n) };
  }
  let blocked: StakePoolSummary["blocked"] = { yes: null, no: null };
  if (actor) {
    const r = await tradeRestrictions(ctx, actor.id, challengeId);
    blocked = { yes: r.buy, no: r.no ?? r.buy };
  }
  return {
    status: m.status,
    pool: m.vaultAddress,
    collateralMint: m.collateralMint,
    closesAt: (pool ? new Date(pool.commitEndTs * 1000) : m.stakeCloseTs)?.toISOString() ?? null,
    marketEndsAt: (pool ? new Date(pool.marketEndTs * 1000) : m.endTs).toISOString(),
    yes: units(pool?.yesTotal ?? m.stakeYes),
    no: units(pool?.noTotal ?? m.stakeNo),
    stakers: pool?.stakers ?? 0,
    lpBps: pool?.lpBps ?? m.stakeLpBps,
    launched: pool?.launched ?? m.status !== "FUNDING",
    market: pool?.market ?? m.marketAddress,
    settled: pool?.settled ?? !!m.stakeSettledAt,
    voided: pool?.voided ?? false,
    winningSide: pool?.winningSide ?? (m.winningOutcome === 1 ? "YES" : m.winningOutcome === 2 ? "NO" : null),
    payoutPool: units(pool?.payoutPool ?? 0n),
    mine,
    blocked,
    error: m.lastError,
  };
}
