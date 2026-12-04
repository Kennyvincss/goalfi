import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { AnchorProvider, type Wallet } from "@anchor-lang/core";
import bs58 from "bs58";
import { CU, PROTOCOL_DAO, PmAmmClient, mapAnchorError, randomU48 } from "@pm-amm/sdk";
import type { ChainConfig } from "./config";
import { toMarketView, type MarketView } from "./market";
import { STAKE_POOL_DEFAULTS } from "./stake-pool";

/**
 * SERVER ONLY. Operations signed by GoalFi's platform market-authority key:
 * market creation and resolution. Business rules (who may resolve, when) are NOT here.
 * The app layer must run `@goalfi/core` evaluateResolution() before calling resolve.
 */

export function loadAuthorityKeypair(secretBase58: string | undefined): Keypair {
  if (!secretBase58) throw new Error("GOALFI_MARKET_AUTHORITY_SECRET is not set");
  const bytes = bs58.decode(secretBase58.trim());
  if (bytes.length !== 64) throw new Error("GOALFI_MARKET_AUTHORITY_SECRET must be a base58 64-byte secret key");
  return Keypair.fromSecretKey(bytes);
}

export class KeypairWallet implements Wallet {
  constructor(readonly payer: Keypair) {}
  get publicKey(): PublicKey {
    return this.payer.publicKey;
  }
  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (tx instanceof VersionedTransaction) tx.sign([this.payer]);
    else tx.partialSign(this.payer);
    return tx;
  }
  async signAllTransactions<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> {
    return Promise.all(txs.map((t) => this.signTransaction(t)));
  }
}

export interface AuthorityContext {
  cfg: ChainConfig;
  connection: Connection;
  keypair: Keypair;
  client: PmAmmClient;
}

export function authorityContext(cfg: ChainConfig, connection: Connection, keypair: Keypair): AuthorityContext {
  const provider = new AnchorProvider(connection, new KeypairWallet(keypair), { commitment: cfg.commitment });
  return { cfg, connection, keypair, client: PmAmmClient.fromProvider(provider, cfg.programId, cfg.collateralMint) };
}

export interface SentTx {
  signature: string;
  slot: number;
}

export class ChainTxError extends Error {
  constructor(
    message: string,
    readonly signature: string | null,
    readonly programError: { code: number; name: string; msg?: string } | null,
    /** false = the RPC rejected it before broadcasting (e.g. failed simulation), so it can never land. */
    readonly broadcast: boolean = true,
  ) {
    super(message);
  }
}

/** Errors the RPC returns when it refuses a transaction during preflight, i.e. nothing was broadcast. */
export function isPreflightRejection(err: unknown): boolean {
  const m = String((err as Error)?.message ?? err);
  return /simulation failed|preflight|insufficient funds for (rent|fee)|no record of a prior credit|blockhash not found/i.test(m);
}

/**
 * Sign, persist-hook, send and confirm. `onSigned` runs BEFORE broadcast so the caller can
 * record the signature (intent row). After a crash, the reconciler can look the tx up.
 */
export async function signSendConfirm(
  connection: Connection,
  ixs: TransactionInstruction[],
  signer: Keypair,
  onSigned?: (signature: string) => Promise<void>,
): Promise<SentTx> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: signer.publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
  tx.sign(signer);
  const signature = bs58.encode(tx.signature!);
  if (onSigned) await onSigned(signature);
  try {
    await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, preflightCommitment: "confirmed" });
  } catch (err) {
    throw new ChainTxError(`send failed: ${(err as Error).message}`, signature, mapAnchorError(err), !isPreflightRejection(err));
  }
  const res = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new ChainTxError(`transaction failed: ${JSON.stringify(res.value.err)}`, signature, mapAnchorError(res.value.err));
  return { signature, slot: res.context.slot };
}

/** A fresh u48 market id (same generator the SDK uses: unpredictable to avoid id front-running). */
export function newOnchainId(): bigint {
  return BigInt(randomU48());
}

export interface CreateMarketParams {
  onchainId: bigint;
  /** Absolute close time = challenge end date. */
  endTs: Date;
  name: string;
  /** 0 = 50/50, else 100..9900. Applies at first deposit. */
  initialPriceBps: number;
}

/**
 * Create a binary market owned by the platform authority. Also ensures the authority's and the
 * protocol DAO's collateral ATAs exist (swap fees are paid into them). Safe to retry: if the
 * PDA already exists the existing market is returned.
 */
export async function createBinaryMarket(
  ctx: AuthorityContext,
  p: CreateMarketParams,
  onSigned?: (signature: string) => Promise<void>,
): Promise<{ market: PublicKey; signature: string | null; view: MarketView }> {
  const market = ctx.client.marketPda(p.onchainId);
  const existing = await ctx.client.fetchMarket(market);
  if (existing) return { market, signature: null, view: toMarketView(market, existing) };

  const authority = ctx.keypair.publicKey;
  const mint = ctx.cfg.collateralMint;
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY }),
    createAssociatedTokenAccountIdempotentInstruction(authority, getAssociatedTokenAddressSync(mint, authority, true), authority, mint),
    createAssociatedTokenAccountIdempotentInstruction(authority, getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), PROTOCOL_DAO, mint),
    await ctx.client.ix.initializeMarket({
      authority,
      marketId: p.onchainId,
      endTs: Math.floor(p.endTs.getTime() / 1000),
      name: p.name,
      initialPriceBps: p.initialPriceBps,
    }),
  ];
  const sent = await signSendConfirm(ctx.connection, ixs, ctx.keypair, onSigned);
  const acc = await ctx.client.fetchMarket(market);
  if (!acc) throw new ChainTxError("market account missing after confirmed creation", sent.signature, null);
  return { market, signature: sent.signature, view: toMarketView(market, acc) };
}

export interface PreparedCreate {
  /** Base64 transaction: already signed by the market authority; the payer's wallet adds its signature and sends it. */
  transaction: string;
  /** What the payer reimburses the authority (lamports): the storage deposit for the market's new accounts. */
  costLamports: number;
  market: PublicKey;
  blockhash: string;
  lastValidBlockHeight: number;
}

/**
 * Creator-paid market creation. The program makes the authority pay the rent for a new market's
 * accounts, and only the authority can later resolve it, so the authority must stay the signer. This
 * builds one atomic transaction in which the payer (the challenge creator's wallet):
 *   1. pays the network fee (fee payer),
 *   2. sends the authority exactly the rent the creation will cost (measured by simulation first),
 *   3. pays for the collateral token accounts if they don't exist yet,
 * and the authority creates the market. If any step fails, nothing happens, including the payment.
 * The authority signs here; the payer's wallet signs and sends. Changing anything breaks the authority's signature.
 */
export async function prepareCreatorPaidMarket(ctx: AuthorityContext, p: CreateMarketParams, payer: PublicKey): Promise<PreparedCreate> {
  const authority = ctx.keypair.publicKey;
  const market = ctx.client.marketPda(p.onchainId);
  if (await ctx.client.fetchMarket(market)) throw new Error("market already exists on-chain");
  const mint = ctx.cfg.collateralMint;
  const create = await ctx.client.ix.initializeMarket({
    authority,
    marketId: p.onchainId,
    endTs: Math.floor(p.endTs.getTime() / 1000),
    name: p.name,
    initialPriceBps: p.initialPriceBps,
  });
  const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY });
  const { blockhash, lastValidBlockHeight } = await ctx.connection.getLatestBlockhash("confirmed");

  // 1) Measure: run the creation alone with the authority paying everything, read the authority's balance after.
  const probe = new TransactionMessage({ payerKey: authority, recentBlockhash: blockhash, instructions: [cu, create] }).compileToLegacyMessage();
  const [before, sim, fee] = await Promise.all([
    ctx.connection.getBalance(authority, "confirmed"),
    ctx.connection.simulateTransaction(new VersionedTransaction(probe), { sigVerify: false, commitment: "confirmed", accounts: { encoding: "base64", addresses: [authority.toBase58()] } }),
    ctx.connection.getFeeForMessage(probe, "confirmed"),
  ]);
  if (sim.value.err) throw new ChainTxError(`market creation would fail: ${JSON.stringify(sim.value.err)}`, null, mapAnchorError({ logs: sim.value.logs ?? [] }));
  const after = sim.value.accounts?.[0]?.lamports;
  if (after === undefined || after === null) throw new Error("couldn't measure the market creation cost");
  const costLamports = Math.max(0, before - after - (fee.value ?? 0));

  // 2) Build the real transaction: payer reimburses first, then everything else.
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(
    cu,
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: authority, lamports: costLamports }),
    createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, authority, true), authority, mint),
    createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), PROTOCOL_DAO, mint),
    create,
  );
  tx.partialSign(ctx.keypair);
  return { transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: true }).toString("base64"), costLamports, market, blockhash, lastValidBlockHeight };
}

/**
 * Resolve a binary market. Idempotent: returns the existing state if already resolved.
 * Refuses before end_ts (the program would reject with MarketNotExpired anyway).
 */
export async function resolveBinaryMarket(
  ctx: AuthorityContext,
  p: { market: PublicKey; side: "YES" | "NO" },
  onSigned?: (signature: string) => Promise<void>,
): Promise<{ signature: string | null; view: MarketView; alreadyResolved: boolean }> {
  const acc = await ctx.client.fetchMarket(p.market);
  if (!acc) throw new Error("market not found on-chain");
  if (!acc.authority.equals(ctx.keypair.publicKey)) throw new Error("platform key is not this market's authority");
  if (acc.resolved) return { signature: null, view: toMarketView(p.market, acc), alreadyResolved: true };
  if (Date.now() / 1000 < Number(acc.endTs.toString())) throw new Error("market has not expired yet");
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
    await ctx.client.ix.resolveMarket({ signer: ctx.keypair.publicKey, market: p.market, side: p.side === "YES" ? "yes" : "no" }),
  ];
  const sent = await signSendConfirm(ctx.connection, ixs, ctx.keypair, onSigned);
  const after = await ctx.client.fetchMarket(p.market);
  if (!after?.resolved) throw new ChainTxError("market not resolved after confirmed tx", sent.signature, null);
  return { signature: sent.signature, view: toMarketView(p.market, after), alreadyResolved: false };
}

/** Multi-outcome: author-side group with equal seeds (SDK flow, multiple txs). */
export async function createGroupMarket(
  ctx: AuthorityContext,
  p: { name: string; legNames: string[]; endTs: Date; budgetPerLegUsdc: number },
  onProgress?: (label: string, step: number) => void,
) {
  const durationSecs = Math.floor((p.endTs.getTime() - Date.now()) / 1000);
  return ctx.client.flows.createGroup({ name: p.name, legNames: p.legNames, durationSecs, budgetPerLegUsdc: p.budgetPerLegUsdc }, onProgress);
}

export async function resolveGroupMarket(
  ctx: AuthorityContext,
  p: { group: PublicKey; legMarkets: PublicKey[]; winningLeg: number | null },
): Promise<void> {
  await ctx.client.flows.resolveGroup({ group: p.group, legMarkets: p.legMarkets, winningLeg: p.winningLeg });
}

// ───────────── Stake pools (pm-AMM "bet vaults") ─────────────

export interface CreateStakePoolParams {
  /** u64 id used in the pool PDA seed, chosen by GoalFi before sending. */
  vaultId: bigint;
  name: string;
  /** When staking closes and the market launches. */
  commitEnd: Date;
  /** When the launched market closes (the challenge's end date). */
  marketEnd: Date;
  lpBps?: number;
  minTotal?: bigint;
  voidGraceSecs?: number;
}

/** pm-AMM bounds for bet vault durations (InvalidCommitDuration / InvalidMarketDuration). */
export function stakePoolDurations(p: { commitEnd: Date; marketEnd: Date }, nowMs = Date.now()) {
  const commitDurationSecs = Math.round((p.commitEnd.getTime() - nowMs) / 1000);
  const marketDurationSecs = Math.round((p.marketEnd.getTime() - p.commitEnd.getTime()) / 1000);
  if (commitDurationSecs < 60 || commitDurationSecs > 7 * 86_400) throw new Error("staking must stay open between 1 minute and 7 days");
  if (marketDurationSecs < 300 || marketDurationSecs > 30 * 86_400) throw new Error("the market must run between 5 minutes and 30 days after staking closes");
  return { commitDurationSecs, marketDurationSecs };
}

async function initializeStakePoolIx(ctx: AuthorityContext, p: CreateStakePoolParams): Promise<TransactionInstruction> {
  const d = stakePoolDurations(p);
  const authority = ctx.keypair.publicKey;
  return ctx.client.ix.initializeBetVault({
    authority,
    vaultId: p.vaultId,
    name: p.name,
    commitDurationSecs: d.commitDurationSecs,
    marketDurationSecs: d.marketDurationSecs,
    minTotal: p.minTotal ?? STAKE_POOL_DEFAULTS.MIN_TOTAL_MICRO,
    lpBps: p.lpBps ?? STAKE_POOL_DEFAULTS.LP_BPS,
    // GoalFi's key resolves (after its verification) and launches; nobody else can.
    resolver: authority,
    allowlist: [],
    voidGraceSecs: p.voidGraceSecs ?? STAKE_POOL_DEFAULTS.VOID_GRACE_SECS,
    collateralMint: ctx.cfg.collateralMint,
  });
}

/** Create a stake pool, GoalFi's key paying. Safe to retry: an existing pool is returned. */
export async function createStakePool(
  ctx: AuthorityContext,
  p: CreateStakePoolParams,
  onSigned?: (signature: string) => Promise<void>,
): Promise<{ pool: PublicKey; signature: string | null }> {
  const pool = ctx.client.betVaultPda(p.vaultId);
  if (await ctx.client.fetchBetVault(pool)) return { pool, signature: null };
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }), await initializeStakePoolIx(ctx, p)];
  const sent = await signSendConfirm(ctx.connection, ixs, ctx.keypair, onSigned);
  if (!(await ctx.client.fetchBetVault(pool))) throw new ChainTxError("stake pool missing after confirmed creation", sent.signature, null);
  return { pool, signature: sent.signature };
}

/**
 * Creator-paid stake pool. Like prepareCreatorPaidMarket: one atomic transaction in which the
 * creator's wallet pays the fee and reimburses GoalFi's key for the pool's storage deposit AND for
 * launching its market later (GoalFi's key launches it when staking closes and pays that deposit then).
 */
export async function prepareCreatorPaidStakePool(ctx: AuthorityContext, p: CreateStakePoolParams, payer: PublicKey): Promise<PreparedCreate & { pool: PublicKey }> {
  const authority = ctx.keypair.publicKey;
  const pool = ctx.client.betVaultPda(p.vaultId);
  if (await ctx.client.fetchBetVault(pool)) throw new Error("stake pool already exists on-chain");
  const init = await initializeStakePoolIx(ctx, p);
  // The launch creates the same accounts as a new market (+ the pool's liquidity position): measure with a throwaway market.
  const probeMarket = await ctx.client.ix.initializeMarket({
    authority, marketId: newOnchainId(), endTs: Math.floor(p.marketEnd.getTime() / 1000), name: p.name, initialPriceBps: 5000,
  });
  const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY });
  const { blockhash, lastValidBlockHeight } = await ctx.connection.getLatestBlockhash("confirmed");
  const probe = new TransactionMessage({ payerKey: authority, recentBlockhash: blockhash, instructions: [cu, init, probeMarket] }).compileToLegacyMessage();
  const [before, sim, fee, lpRent] = await Promise.all([
    ctx.connection.getBalance(authority, "confirmed"),
    ctx.connection.simulateTransaction(new VersionedTransaction(probe), { sigVerify: false, commitment: "confirmed", accounts: { encoding: "base64", addresses: [authority.toBase58()] } }),
    ctx.connection.getFeeForMessage(probe, "confirmed"),
    ctx.connection.getMinimumBalanceForRentExemption(8 + 176),
  ]);
  if (sim.value.err) throw new ChainTxError(`stake pool creation would fail: ${JSON.stringify(sim.value.err)}`, null, mapAnchorError({ logs: sim.value.logs ?? [] }));
  const after = sim.value.accounts?.[0]?.lamports;
  if (after === undefined || after === null) throw new Error("couldn't measure the stake pool cost");
  const LAUNCH_FEE = 20_000; // the launch transaction's own network fee, with room for a priority fee
  const costLamports = Math.max(0, before - after - (fee.value ?? 0)) + lpRent + LAUNCH_FEE;

  const mint = ctx.cfg.collateralMint;
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: authority, lamports: costLamports }),
    // Swap fees go to the protocol DAO's token account once the market trades.
    createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), PROTOCOL_DAO, mint),
    init,
  );
  tx.partialSign(ctx.keypair);
  return {
    transaction: tx.serialize({ requireAllSignatures: false, verifySignatures: true }).toString("base64"),
    costLamports, market: pool, pool, blockhash, lastValidBlockHeight,
  };
}

/**
 * When staking has closed: launch the pool's market at the stake-implied odds. GoalFi's key pays the
 * new accounts' deposit. Idempotent: an already-launched pool returns its market.
 */
export async function launchStakePool(
  ctx: AuthorityContext,
  p: { pool: PublicKey; marketId: bigint },
  onSigned?: (signature: string) => Promise<void>,
): Promise<{ market: PublicKey; signature: string | null }> {
  const v = await ctx.client.fetchBetVault(p.pool);
  if (!v) throw new Error("stake pool not found on-chain");
  if (v.launched) return { market: v.market, signature: null };
  const mint = v.collateralMint;
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY }),
    createAssociatedTokenAccountIdempotentInstruction(ctx.keypair.publicKey, getAssociatedTokenAddressSync(mint, PROTOCOL_DAO, true), PROTOCOL_DAO, mint),
    await ctx.client.ix.launchBetVault({ payer: ctx.keypair.publicKey, betVault: p.pool, marketId: p.marketId, collateralMint: mint }),
  ];
  const sent = await signSendConfirm(ctx.connection, ixs, ctx.keypair, onSigned);
  const after = await ctx.client.fetchBetVault(p.pool);
  if (!after?.launched) throw new ChainTxError("stake pool not launched after confirmed tx", sent.signature, null);
  return { market: after.market, signature: sent.signature };
}

/**
 * Record the result on the pool's market (resolver only, after it closes), then settle the pool so
 * winners can claim. Idempotent: each step is skipped if already done on-chain.
 */
export async function resolveStakePool(
  ctx: AuthorityContext,
  p: { pool: PublicKey; side: "YES" | "NO" },
  onSigned?: (signature: string) => Promise<void>,
): Promise<{ signature: string | null; settleSignature: string | null }> {
  const v = await ctx.client.fetchBetVault(p.pool);
  if (!v) throw new Error("stake pool not found on-chain");
  if (!v.launched) throw new Error("stake pool never launched a market");
  if (!v.resolver.equals(ctx.keypair.publicKey)) throw new Error("platform key is not this stake pool's resolver");
  const m = await ctx.client.fetchMarket(v.market);
  if (!m) throw new Error("stake pool market not found on-chain");
  let signature: string | null = null;
  if (!m.resolved) {
    if (Date.now() / 1000 < Number(m.endTs.toString())) throw new Error("market has not expired yet");
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: CU.DEFAULT }),
      await ctx.client.ix.resolveBetVault({ resolver: ctx.keypair.publicKey, betVault: p.pool, market: v.market, side: p.side === "YES" ? "yes" : "no" }),
    ];
    signature = (await signSendConfirm(ctx.connection, ixs, ctx.keypair, onSigned)).signature;
  }
  const s = await settleStakePool(ctx, { pool: p.pool });
  return { signature, settleSignature: s.signature };
}

/** Collect the pool's winnings from its resolved market and freeze the payout. Permissionless; idempotent. */
export async function settleStakePool(ctx: AuthorityContext, p: { pool: PublicKey }): Promise<{ signature: string | null }> {
  const v = await ctx.client.fetchBetVault(p.pool);
  if (!v) throw new Error("stake pool not found on-chain");
  if (v.settled || v.voided) return { signature: null };
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: CU.HEAVY }),
    await ctx.client.ix.settleBetVault({ signer: ctx.keypair.publicKey, betVault: p.pool, market: v.market, collateralMint: v.collateralMint }),
  ];
  return { signature: (await signSendConfirm(ctx.connection, ixs, ctx.keypair)).signature };
}
