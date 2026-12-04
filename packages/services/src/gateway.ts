/**
 * The only seam between business services and Solana. Production uses `createChainGateway()`
 * (./chain-gateway.ts, built on @goalfi/chain + @pm-amm/sdk). Tests inject an in-memory
 * implementation. Services never import the SDK directly.
 */
export interface OnchainMarketState {
  address: string;
  resolved: boolean;
  winningSide: "YES" | "NO" | "UNKNOWN" | null;
  endTs: number;
  hasLiquidity: boolean;
  yesPrice: number;
  reserveYes: number;
  reserveNo: number;
  lEff: number;
  poolValue: number;
}

/** A stake pool ("bet vault") as read from the chain. Amounts in micro-units. */
export interface OnchainStakePool {
  address: string;
  commitEndTs: number;
  marketEndTs: number;
  yesTotal: bigint;
  noTotal: bigint;
  stakers: number;
  minTotal: bigint;
  lpBps: number;
  launched: boolean;
  market: string | null;
  /** Launch odds (bps of YES). */
  priceBps: number;
  settled: boolean;
  winningSide: "YES" | "NO" | null;
  payoutPool: bigint;
  refunding: boolean;
  voided: boolean;
}

export interface UserTxResult {
  status: "PENDING" | "FAILED" | "CONFIRMED";
  reason?: string;
  slot?: number;
  /** Net balance changes of the signer for this market's collateral / YES / NO (micro-units). */
  deltas?: { collateral: bigint; yes: bigint; no: bigint };
}

export interface MarketGateway {
  readonly cluster: "DEVNET" | "MAINNET";
  readonly programId: string;
  readonly collateralMint: string;
  readonly collateralSymbol: string;
  readonly authority: string;
  newOnchainId(): bigint;
  marketAddressFor(onchainId: bigint): string;
  createBinaryMarket(
    p: { onchainId: bigint; endTs: Date; name: string; initialPriceBps: number },
    onSigned: (signature: string) => Promise<void>,
  ): Promise<{ address: string; signature: string | null }>;
  resolveBinaryMarket(
    p: { address: string; side: "YES" | "NO" },
    onSigned: (signature: string) => Promise<void>,
  ): Promise<{ signature: string | null }>;
  fetchMarket(address: string): Promise<OnchainMarketState | null>;
  verifyUserTx(signature: string, p: { owner: string; market: string }): Promise<UserTxResult>;
  /** YES / NO shares a wallet currently holds on a market (micro-units). */
  readHoldings(p: { owner: string; market: string }): Promise<{ yes: bigint; no: bigint }>;
  explorerTxUrl(signature: string): string;
  /**
   * Creator-paid creation: an authority-signed transaction in which `payer` reimburses the market's
   * setup cost and pays the fee; the payer's wallet signs and sends it. Optional.
   */
  prepareCreatorPaidMarket?(p: { onchainId: bigint; endTs: Date; name: string; initialPriceBps: number; payer: string }): Promise<{ transaction: string; costLamports: number; lastValidBlockHeight: number }>;

  // ── Stake pools ──
  stakePoolAddressFor(onchainId: bigint): string;
  /** Create a stake pool, GoalFi's key paying. Idempotent by id. */
  createStakePool(
    p: { onchainId: bigint; name: string; commitEnd: Date; marketEnd: Date },
    onSigned: (signature: string) => Promise<void>,
  ): Promise<{ address: string; signature: string | null }>;
  /** Creator-paid stake pool: like prepareCreatorPaidMarket, and also covers launching its market later. Optional. */
  prepareCreatorPaidStakePool?(p: { onchainId: bigint; name: string; commitEnd: Date; marketEnd: Date; payer: string }): Promise<{ transaction: string; costLamports: number; lastValidBlockHeight: number }>;
  fetchStakePool(address: string): Promise<OnchainStakePool | null>;
  /** After staking closes: launch the pool's market (GoalFi's key pays). Idempotent. */
  launchStakePool(p: { address: string; marketOnchainId: bigint }, onSigned: (signature: string) => Promise<void>): Promise<{ market: string; signature: string | null }>;
  /** Resolve the pool's market, then settle the pool so winners can claim. Idempotent. */
  resolveStakePool(p: { address: string; side: "YES" | "NO" }, onSigned: (signature: string) => Promise<void>): Promise<{ signature: string | null }>;
  /** Settle a pool whose market is resolved. Idempotent (null = nothing to do). */
  settleStakePool(p: { address: string }): Promise<{ signature: string | null }>;
  /** A wallet's stake in a pool; null if none (or already claimed/refunded). */
  readStake(p: { owner: string; pool: string }): Promise<{ yes: bigint; no: bigint } | null>;
  /** SOL balance of the market key (lamports), for low-balance alerts. Optional. */
  authorityLamports?(): Promise<number>;
}
