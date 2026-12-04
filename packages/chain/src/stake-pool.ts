import { ComputeBudgetProgram, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CU, decodeName, type BetVaultAccount, type PmAmmClient } from "@pm-amm/sdk";

/**
 * Stake pools ("bet vaults" in the pm-AMM program). People stake YES or NO into a pot during a
 * staking window. When it closes, the pot launches a normal YES/NO market at the odds the stakes
 * imply, and part of the pot becomes that market's liquidity, so nobody has to fund it. After
 * the result, the winning side splits the pot (never less than they staked).
 *
 * Isomorphic: read helpers and the unsigned transactions a staker's wallet signs.
 * GoalFi-key actions (create, launch, resolve, settle) are in ./authority.ts.
 */

export const STAKE_POOL_DEFAULTS = {
  /** Share of the pot that becomes market liquidity (capped on-chain at the favourite's share). */
  LP_BPS: 5000,
  /** Both sides need at least the 1-unit minimum stake. */
  MIN_TOTAL_MICRO: 2_000_000n,
  /** If GoalFi never settles, anyone may refund every stake this long after the market closes. */
  VOID_GRACE_SECS: 14 * 86_400,
  MIN_STAKE_MICRO: 1_000_000n,
} as const;

export type StakeSide = "YES" | "NO";

export interface StakePoolView {
  address: string;
  vaultId: string;
  authority: string;
  resolver: string;
  collateralMint: string;
  name: string;
  commitEndTs: number;
  marketEndTs: number;
  yesTotal: bigint;
  noTotal: bigint;
  stakers: number;
  minTotal: bigint;
  lpBps: number;
  effectiveLpBps: number;
  launched: boolean;
  /** Launch odds (bps of YES). */
  priceBps: number;
  market: string | null;
  settled: boolean;
  winningSide: StakeSide | null;
  /** What the winning side splits (frozen at settlement). */
  payoutPool: bigint;
  refunding: boolean;
  voided: boolean;
  voidGraceSecs: number;
}

const big = (v: { toString(): string }) => BigInt(v.toString());

export function toStakePoolView(address: PublicKey, v: BetVaultAccount): StakePoolView {
  const market = v.market.equals(PublicKey.default) ? null : v.market.toBase58();
  return {
    address: address.toBase58(),
    vaultId: v.vaultId.toString(),
    authority: v.authority.toBase58(),
    resolver: v.resolver.toBase58(),
    collateralMint: v.collateralMint.toBase58(),
    name: decodeName(v.name),
    commitEndTs: Number(v.commitEndTs.toString()),
    marketEndTs: Number(v.marketEndTs.toString()),
    yesTotal: big(v.yesTotal),
    noTotal: big(v.noTotal),
    stakers: v.commitCount,
    minTotal: big(v.minTotal),
    lpBps: v.lpBps,
    effectiveLpBps: v.effectiveLpBps,
    launched: v.launched,
    priceBps: v.priceBps,
    market,
    settled: v.settled,
    winningSide: v.winningSide === 1 ? "YES" : v.winningSide === 2 ? "NO" : null,
    payoutPool: big(v.payoutPool),
    refunding: v.refunding,
    voided: v.voided,
    voidGraceSecs: Number(v.voidGraceSecs.toString()),
  };
}

export async function fetchStakePoolView(client: PmAmmClient, address: PublicKey | string): Promise<StakePoolView | null> {
  const pk = typeof address === "string" ? new PublicKey(address) : address;
  const v = await client.fetchBetVault(pk);
  return v ? toStakePoolView(pk, v) : null;
}

/** A wallet's stake in a pool (micro-units). Null once it has been claimed or refunded (the program closes it). */
export async function readStake(client: PmAmmClient, pool: PublicKey | string, owner: PublicKey | string): Promise<{ yes: bigint; no: bigint } | null> {
  const p = await client.fetchBetPosition(new PublicKey(pool), new PublicKey(owner));
  return p ? { yes: big(p.yesAmount), no: big(p.noAmount) } : null;
}

/** Odds and payouts, for display (float math; the program rounds down to the micro-unit). Any consistent unit. */
export const stakeMath = {
  /** YES chance implied by the stakes, 0–1. NaN with no stakes. */
  yesOdds(yesTotal: number, noTotal: number): number {
    return yesTotal + noTotal > 0 ? yesTotal / (yesTotal + noTotal) : NaN;
  },
  /** What a stake would pay if its side wins and nobody trades: its share of the whole pot. */
  payoutIfWins(yesTotal: number, noTotal: number, side: StakeSide, stake: number): number {
    const basis = side === "YES" ? yesTotal : noTotal;
    return basis > 0 ? ((yesTotal + noTotal) * stake) / basis : 0;
  },
  /** The part of the pot that never goes into the market: the guaranteed floor the winners share. */
  kept(yesTotal: number, noTotal: number, lpBps: number): number {
    return ((yesTotal + noTotal) * (10_000 - stakeMath.effectiveLpBps(yesTotal, noTotal, lpBps))) / 10_000;
  },
  effectiveLpBps(yesTotal: number, noTotal: number, lpBps: number): number {
    const p = stakeMath.yesOdds(yesTotal, noTotal) * 10_000;
    return Number.isNaN(p) ? lpBps : Math.min(lpBps, Math.max(p, 10_000 - p));
  },
};

/** Why a pool can't launch when staking closes, or null if it can. Mirrors the program's checks. */
export function launchBlocker(v: Pick<StakePoolView, "yesTotal" | "noTotal" | "minTotal">): string | null {
  if (v.yesTotal === 0n || v.noTotal === 0n) return "Nobody staked on one of the sides";
  if (v.yesTotal + v.noTotal < v.minTotal) return "Not enough was staked";
  const bps = Number((v.yesTotal * 10_000n) / (v.yesTotal + v.noTotal));
  if (bps < 100 || bps > 9900) return "The stakes were too one-sided (odds must be between 1% and 99%)";
  return null;
}

async function finalize(client: PmAmmClient, feePayer: PublicKey, ixs: TransactionInstruction[]): Promise<Transaction> {
  const { blockhash, lastValidBlockHeight } = await client.connection.getLatestBlockhash("confirmed");
  return new Transaction({ feePayer, blockhash, lastValidBlockHeight }).add(...ixs);
}

const ensureAta = (owner: PublicKey, mint: PublicKey) =>
  createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, owner), owner, mint);

export interface StakePoolKeys {
  pool: PublicKey;
  collateralMint: PublicKey;
}

export async function buildStakeTx(client: PmAmmClient, p: { owner: PublicKey; keys: StakePoolKeys; side: StakeSide; amount: bigint }): Promise<Transaction> {
  return finalize(client, p.owner, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
    ensureAta(p.owner, p.keys.collateralMint),
    await client.ix.betCommit({ signer: p.owner, betVault: p.keys.pool, side: p.side === "YES" ? "yes" : "no", amount: p.amount, collateralMint: p.keys.collateralMint }),
  ]);
}

/** Winners collect their share (or everyone gets a pro-rata refund if the pool was voided). */
export async function buildClaimStakeTx(client: PmAmmClient, p: { owner: PublicKey; keys: StakePoolKeys }): Promise<Transaction> {
  return finalize(client, p.owner, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
    ensureAta(p.owner, p.keys.collateralMint),
    await client.ix.claimBet({ signer: p.owner, betVault: p.keys.pool, collateralMint: p.keys.collateralMint }),
  ]);
}

/** 1:1 refund when the pool can never launch (e.g. only one side staked). */
export async function buildRefundStakeTx(client: PmAmmClient, p: { owner: PublicKey; keys: StakePoolKeys }): Promise<Transaction> {
  return finalize(client, p.owner, [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
    ensureAta(p.owner, p.keys.collateralMint),
    await client.ix.refundBet({ signer: p.owner, betVault: p.keys.pool, collateralMint: p.keys.collateralMint }),
  ]);
}
