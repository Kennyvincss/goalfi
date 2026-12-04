import { audit } from "./audit";
import { flagHostTrade, flagSelfBet, isOfficial, noBetBlockReason } from "./integrity";
import { publishedStatus } from "@goalfi/core";
import type { TxKind } from "@goalfi/db";
import { z } from "zod";
import { afterPublish } from "./challenges";
import { link, type Actor, type ServiceContext } from "./context";
import { conflict, invalid, notFound, ServiceError } from "./errors";
import { notify } from "./notifications";

const USER_KINDS = [
  "DEPOSIT_LIQUIDITY", "WITHDRAW_LIQUIDITY", "BUY_YES", "BUY_NO", "SELL_YES", "SELL_NO", "REDEEM_PAIR", "CLAIM_WINNINGS", "CLAIM_LP_RESIDUALS",
  // Stake pools: stake, collect winnings (or a voided pool's refund), take a stake back when the pool never launched.
  "VAULT_COMMIT", "VAULT_CLAIM", "VAULT_REFUND",
] as const;
const POOL_KINDS: readonly TxKind[] = ["VAULT_COMMIT", "VAULT_CLAIM", "VAULT_REFUND"];

export const SubmitTxSchema = z.object({
  signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/, "Invalid transaction signature"),
  marketId: z.string().min(1),
  kind: z.enum(USER_KINDS),
  /** VAULT_COMMIT: the side staked (1 = YES, 2 = NO). Checked against the wallet's on-chain stake. */
  outcome: z.union([z.literal(1), z.literal(2)]).optional(),
}).refine((t) => t.kind !== "VAULT_COMMIT" || t.outcome !== undefined, { path: ["outcome"], message: "Say which side was staked" });

/**
 * Expected sign of each balance change for a declared kind. The chain's actual balance deltas
 * are the source of truth; a declared kind that contradicts them is rejected.
 */
function matchesKind(kind: TxKind, d: { collateral: bigint; yes: bigint; no: bigint }): boolean {
  switch (kind) {
    case "BUY_YES": return d.collateral < 0n && d.yes > 0n;
    case "BUY_NO": return d.collateral < 0n && d.no > 0n;
    case "SELL_YES": return d.yes < 0n && d.collateral > 0n;
    case "SELL_NO": return d.no < 0n && d.collateral > 0n;
    case "DEPOSIT_LIQUIDITY": return d.collateral < 0n;
    case "REDEEM_PAIR": return d.yes < 0n && d.no < 0n && d.collateral > 0n;
    case "CLAIM_WINNINGS": return d.collateral >= 0n && (d.yes <= 0n && d.no <= 0n);
    case "WITHDRAW_LIQUIDITY":
    case "CLAIM_LP_RESIDUALS": return d.yes >= 0n && d.no >= 0n;
    case "VAULT_COMMIT": return d.collateral < 0n;
    case "VAULT_CLAIM":
    case "VAULT_REFUND": return d.collateral >= 0n;
    default: return false;
  }
}

/** The user reports a signature they sent from their wallet. Recorded PENDING, then verified on-chain. */
export async function submitUserTransaction(ctx: ServiceContext, actor: Actor, raw: unknown) {
  const parsed = SubmitTxSchema.safeParse(raw);
  if (!parsed.success) throw invalid("Validation failed", z.flattenError(parsed.error).fieldErrors);
  if (!actor.walletAddress) throw invalid("Link a wallet first");
  const { signature, marketId, kind, outcome } = parsed.data;
  const market = await ctx.db.market.findUnique({ where: { id: marketId } });
  const pool = POOL_KINDS.includes(kind);
  if (!market || !(pool ? market.vaultAddress : market.marketAddress)) throw notFound(pool ? "Stake pool not found" : "Market not found");
  if (ctx.gateway && market.cluster !== ctx.gateway.cluster) throw conflict("This was a test market on another Solana network and is closed.");
  const existing = await ctx.db.transaction.findUnique({ where: { signature } });
  if (existing) {
    if (existing.userId !== actor.id) throw conflict("This transaction was already submitted by another account");
    return existing.status === "PENDING" ? reconcileTransaction(ctx, existing.id) : existing;
  }
  const tx = await ctx.db.transaction.create({ data: { signature, kind, marketId, userId: actor.id, status: "PENDING", outcome: kind === "VAULT_COMMIT" ? outcome : null } });
  return reconcileTransaction(ctx, tx.id);
}

/** Verify a PENDING transaction against the chain and apply its effects exactly once. */
export async function reconcileTransaction(ctx: ServiceContext, txId: string) {
  const gw = ctx.gateway;
  if (!gw) throw new ServiceError(503, "Chain access is not configured on this server");
  const tx = await ctx.db.transaction.findUnique({ where: { id: txId }, include: { user: true, market: { include: { challenge: true } } } });
  if (!tx) throw notFound();
  if (tx.status !== "PENDING") return tx;
  const poolTx = POOL_KINDS.includes(tx.kind);
  // Stake-pool transactions touch the pool account; trades touch the market.
  const target = poolTx ? tx.market?.vaultAddress : tx.market?.marketAddress;
  if (!tx.user?.walletAddress || !target) {
    return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: "Missing wallet or market" } });
  }
  if (poolTx) return reconcilePoolTransaction(ctx, { ...tx, wallet: tx.user.walletAddress, pool: target });
  const v = await gw.verifyUserTx(tx.signature, { owner: tx.user.walletAddress, market: target }).catch((e: Error) => ({ status: "PENDING" as const, reason: e.message }));
  if (v.status === "PENDING") return ctx.db.transaction.update({ where: { id: tx.id }, data: { attempts: { increment: 1 }, error: v.reason ?? null } });
  if (v.status === "FAILED" || !v.deltas)
    return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: v.reason ?? "failed", slot: v.slot ? BigInt(v.slot) : null } });
  const d = v.deltas;
  if (!matchesKind(tx.kind, d))
    return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: `On-chain balance changes do not match ${tx.kind}` } });

  const market = tx.market!;
  const isBuy = tx.kind === "BUY_YES" || tx.kind === "BUY_NO";
  const isSell = tx.kind === "SELL_YES" || tx.kind === "SELL_NO";
  const outcome = tx.kind.endsWith("YES") ? 1 : tx.kind.endsWith("NO") ? 2 : null;
  const amount = isBuy || tx.kind === "DEPOSIT_LIQUIDITY" ? -d.collateral : isSell ? -(outcome === 1 ? d.yes : d.no) : d.collateral > 0n ? d.collateral : 0n;
  const output = isBuy ? (outcome === 1 ? d.yes : d.no) : isSell ? d.collateral : null;

  const confirmed = await ctx.db.$transaction(async (db) => {
    // Conditional: only the first reconciler to flip PENDING→CONFIRMED applies effects.
    const upd = await db.transaction.updateMany({
      where: { id: tx.id, status: "PENDING" },
      data: { status: "CONFIRMED", confirmedAt: ctx.now(), slot: v.slot ? BigInt(v.slot) : null, amount, outputAmount: output, outcome, error: null },
    });
    if (upd.count === 0) return false;
    if (outcome && (isBuy || isSell)) {
      const key = { userId_marketId_outcome: { userId: tx.userId!, marketId: market.id, outcome } };
      await db.position.upsert({
        where: key,
        create: {
          userId: tx.userId!, marketId: market.id, outcome, lastSignature: tx.signature,
          amount: isBuy ? amount : 0n, sharesBought: isBuy ? output ?? 0n : 0n, sharesSold: isSell ? amount : 0n, usdcReceived: isSell ? output ?? 0n : 0n,
        },
        update: {
          lastSignature: tx.signature,
          ...(isBuy ? { amount: { increment: amount }, sharesBought: { increment: output ?? 0n } } : { sharesSold: { increment: amount }, usdcReceived: { increment: output ?? 0n } }),
        },
      });
    }
    if (tx.kind === "DEPOSIT_LIQUIDITY") {
      const m = await db.market.update({ where: { id: market.id }, data: { fundedAmount: { increment: amount } } });
      if (m.status === "AWAITING_LIQUIDITY" && m.fundedAmount >= m.liquidityTargetUsdc) {
        await db.market.update({ where: { id: m.id }, data: { status: "OPEN" } });
        await db.challenge.updateMany({ where: { id: m.challengeId, status: "PENDING_MARKET" }, data: { status: publishedStatus(market.challenge.startDate, ctx.now()) } });
      }
    }
    return true;
  });
  if (confirmed) {
    await snapshotMarket(ctx, market.id).catch(() => undefined);
    const after = await ctx.db.market.findUniqueOrThrow({ where: { id: market.id }, include: { challenge: true } });
    if (tx.kind === "DEPOSIT_LIQUIDITY" && after.status === "OPEN") await afterPublish(ctx, after.challengeId);
    const url = link(ctx, `/challenges/${after.challenge.slug}`);
    if (isBuy && (await isOfficial(ctx, tx.userId!, after.challengeId))) {
      await flagHostTrade(ctx, after.challengeId, tx.userId!, tx.kind);
    } else if (tx.kind === "BUY_NO" && (await noBetBlockReason(ctx, tx.userId!, after.challengeId))) {
      // GoalFi's trade screen doesn't offer this, but a wallet can sign anything: record it publicly.
      if (!(await flagSelfBet(ctx, after.challengeId, tx.userId!, "goalfi_trade")))
        await audit(ctx.db, tx.userId!, "market.self_bet", "Challenge", after.challengeId, { source: "goalfi_trade", role: "creator" });
    }
    if (isBuy || isSell)
      await notify(ctx.db, [tx.userId!], { type: "TRADE_CONFIRMED", message: `Trade confirmed: ${tx.kind.replace("_", " ").toLowerCase()} in “${after.challenge.title}”`, link: url, dedupKey: `TX:${tx.signature}` });
    if (tx.kind === "CLAIM_WINNINGS")
      await notify(ctx.db, [tx.userId!], { type: "CLAIM_CONFIRMED", message: `Winnings claimed from “${after.challenge.title}”`, link: url, dedupKey: `TX:${tx.signature}` });
  }
  return ctx.db.transaction.findUniqueOrThrow({ where: { id: tx.id } });
}

/** Stake, claim or refund on a stake pool: verify on-chain, then record it exactly once. */
async function reconcilePoolTransaction(
  ctx: ServiceContext,
  tx: { id: string; signature: string; kind: TxKind; outcome: number | null; userId: string | null; wallet: string; pool: string; market: { id: string; challengeId: string; challenge: { title: string; slug: string } } | null },
) {
  const gw = ctx.gateway!;
  const v = await gw.verifyUserTx(tx.signature, { owner: tx.wallet, market: tx.pool }).catch((e: Error) => ({ status: "PENDING" as const, reason: e.message }));
  if (v.status === "PENDING") return ctx.db.transaction.update({ where: { id: tx.id }, data: { attempts: { increment: 1 }, error: v.reason ?? null } });
  if (v.status === "FAILED" || !v.deltas)
    return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: v.reason ?? "failed", slot: v.slot ? BigInt(v.slot) : null } });
  if (!matchesKind(tx.kind, v.deltas))
    return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: `On-chain balance changes do not match ${tx.kind}` } });
  let outcome = tx.outcome;
  if (tx.kind === "VAULT_COMMIT") {
    // The declared side must match what the wallet actually has staked on-chain.
    const stake = await gw.readStake({ owner: tx.wallet, pool: tx.pool }).catch(() => null);
    const has = (side: number | null) => (side === 1 ? (stake?.yes ?? 0n) : side === 2 ? (stake?.no ?? 0n) : 0n) > 0n;
    if (!has(outcome)) outcome = has(1) ? 1 : has(2) ? 2 : null;
    if (!outcome) return ctx.db.transaction.update({ where: { id: tx.id }, data: { status: "FAILED", error: "No stake found on-chain for this wallet" } });
  }
  const amount = tx.kind === "VAULT_COMMIT" ? -v.deltas.collateral : v.deltas.collateral;
  const upd = await ctx.db.transaction.updateMany({
    where: { id: tx.id, status: "PENDING" },
    data: { status: "CONFIRMED", confirmedAt: ctx.now(), slot: v.slot ? BigInt(v.slot) : null, amount, outcome, error: null },
  });
  const m = tx.market!;
  if (upd.count === 1 && tx.userId) {
    const url = link(ctx, `/challenges/${m.challenge.slug}`);
    const usdc = (Number(amount) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 2 });
    if (tx.kind === "VAULT_COMMIT") {
      const pool = await gw.fetchStakePool(tx.pool).catch(() => null);
      if (pool) await ctx.db.market.update({ where: { id: m.id }, data: { stakeYes: pool.yesTotal, stakeNo: pool.noTotal } });
      if (await isOfficial(ctx, tx.userId, m.challengeId)) await flagHostTrade(ctx, m.challengeId, tx.userId, "VAULT_COMMIT");
      else if (outcome === 2 && (await noBetBlockReason(ctx, tx.userId, m.challengeId))) await flagSelfBet(ctx, m.challengeId, tx.userId, "goalfi_trade");
      await notify(ctx.db, [tx.userId], { type: "TRADE_CONFIRMED", message: `Stake confirmed: ${usdc} on ${outcome === 1 ? "YES" : "NO"} in “${m.challenge.title}”`, link: url, dedupKey: `TX:${tx.signature}` });
    } else {
      await notify(ctx.db, [tx.userId], {
        type: "CLAIM_CONFIRMED",
        message: tx.kind === "VAULT_REFUND" ? `Stake returned: ${usdc} from “${m.challenge.title}”` : `Collected ${usdc} from the stake pool of “${m.challenge.title}”`,
        link: url, dedupKey: `TX:${tx.signature}`,
      });
    }
  }
  return ctx.db.transaction.findUniqueOrThrow({ where: { id: tx.id } });
}

/** Read on-chain pool state and store a price snapshot (indexer + after each trade). */
export async function snapshotMarket(ctx: ServiceContext, marketId: string) {
  const gw = ctx.gateway;
  if (!gw) return null;
  const m = await ctx.db.market.findUnique({ where: { id: marketId } });
  if (!m?.marketAddress) return null;
  const s = await gw.fetchMarket(m.marketAddress);
  if (!s || !s.hasLiquidity) return null;
  const snap = await ctx.db.marketSnapshot.create({
    data: { marketId, yesPrice: s.yesPrice, reserveYes: s.reserveYes, reserveNo: s.reserveNo, lEff: s.lEff, poolValue: s.poolValue },
  });
  await ctx.db.market.update({ where: { id: marketId }, data: { liquidity: BigInt(Math.floor(s.poolValue)) } });
  await priceMoveAlert(ctx, marketId, s.yesPrice).catch((e) => console.error("[price alert]", (e as Error).message));
  return snap;
}

/** A move of this size (in probability) since the last alert notifies holders and participants. */
export const PRICE_ALERT_MOVE = 0.15;

/** Tell people with a stake (YES/NO holders recorded by GoalFi, and participants) about a big price move. */
export async function priceMoveAlert(ctx: ServiceContext, marketId: string, yes: number): Promise<boolean> {
  if (!Number.isFinite(yes)) return false;
  const m = await ctx.db.market.findUnique({ where: { id: marketId }, include: { challenge: { select: { id: true, slug: true, title: true } } } });
  if (!m || m.status !== "OPEN") return false;
  const prev = m.lastAlertPrice;
  if (prev === null) {
    await ctx.db.market.updateMany({ where: { id: marketId, lastAlertPrice: null }, data: { lastAlertPrice: yes } });
    return false;
  }
  if (Math.abs(yes - prev) < PRICE_ALERT_MOVE) return false;
  // Conditional update: concurrent snapshots alert once.
  const r = await ctx.db.market.updateMany({ where: { id: marketId, lastAlertPrice: prev }, data: { lastAlertPrice: yes } });
  if (r.count !== 1) return false;
  const [holders, participants] = await Promise.all([
    ctx.db.position.findMany({ where: { marketId }, select: { userId: true, sharesBought: true, sharesSold: true } }),
    ctx.db.participant.findMany({ where: { challengeId: m.challenge.id, status: { not: "WITHDRAWN" } }, select: { userId: true } }),
  ]);
  const users = [...new Set([...holders.filter((h) => h.sharesBought > h.sharesSold).map((h) => h.userId), ...participants.map((p) => p.userId)])];
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  await notify(ctx.db, users, {
    type: "MARKET_UPDATE",
    message: `${yes > prev ? "📈" : "📉"} “${m.challenge.title}”: YES moved from ${pct(prev)} to ${pct(yes)}.`,
    link: link(ctx, `/markets/${m.challenge.slug}`),
    dedupKey: `PRICE:${marketId}:${pct(prev)}:${pct(yes)}:${ctx.now().getTime()}`,
  });
  return true;
}

/** Reconciler pass for transactions still PENDING (e.g. the browser closed before confirmation). */
export async function reconcilePendingTransactions(ctx: ServiceContext, olderThanSecs = 20, maxAttempts = 60): Promise<number> {
  const cutoff = new Date(ctx.now().getTime() - olderThanSecs * 1000);
  const pending = await ctx.db.transaction.findMany({ where: { status: "PENDING", createdAt: { lt: cutoff }, userId: { not: null } }, take: 50 });
  for (const t of pending) {
    if (t.attempts >= maxAttempts) await ctx.db.transaction.update({ where: { id: t.id }, data: { status: "FAILED", error: "Not found on-chain after retries (expired)" } });
    else await reconcileTransaction(ctx, t.id).catch(() => undefined);
  }
  return pending.length;
}

export const _test = { matchesKind };
export type { Actor };
