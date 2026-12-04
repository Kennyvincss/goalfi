import type { MarketGateway, OnchainMarketState, OnchainStakePool, UserTxResult } from "../gateway";

/**
 * TEST-ONLY in-memory MarketGateway. Mirrors the pm-AMM program's observable rules that services
 * rely on (idempotent create by id, resolve only after end_ts and only once). Never used in production.
 */
export class FakeGateway implements MarketGateway {
  cluster = "DEVNET" as const;
  programId = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
  collateralMint = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
  collateralSymbol = "mUSDC";
  authority = "AuthorityPubkey1111111111111111111111111111";
  markets = new Map<string, OnchainMarketState>();
  txs = new Map<string, UserTxResult>();
  failNextCreate = false;
  private seq = 1n;
  constructor(private readonly clock: () => Date) {}
  newOnchainId() { return this.seq++; }
  marketAddressFor(id: bigint) { return `Market${id.toString().padStart(38, "1")}`; }
  async createBinaryMarket(p: { onchainId: bigint; endTs: Date; name: string; initialPriceBps: number }, onSigned: (s: string) => Promise<void>) {
    const address = this.marketAddressFor(p.onchainId);
    if (this.markets.has(address)) return { address, signature: null };
    if (this.failNextCreate) { this.failNextCreate = false; throw new Error("blockhash not found"); }
    const sig = `CreateSig${p.onchainId}`.padEnd(88, "1");
    await onSigned(sig);
    this.markets.set(address, { address, resolved: false, winningSide: null, endTs: Math.floor(p.endTs.getTime() / 1000), hasLiquidity: false, yesPrice: NaN, reserveYes: 0, reserveNo: 0, lEff: 0, poolValue: 0 });
    return { address, signature: sig };
  }
  /** Creator-paid creation: remembers what was prepared; `landPrepared` plays the creator's wallet sending it. */
  prepared: { onchainId: bigint; payer: string; endTs: Date }[] = [];
  async prepareCreatorPaidMarket(p: { onchainId: bigint; endTs: Date; name: string; initialPriceBps: number; payer: string }) {
    this.prepared.push({ onchainId: p.onchainId, payer: p.payer, endTs: p.endTs });
    return { transaction: Buffer.from(JSON.stringify({ id: p.onchainId.toString(), payer: p.payer })).toString("base64"), costLamports: 19_321_280, lastValidBlockHeight: 1000 };
  }
  landPrepared(onchainId: bigint) {
    const p = this.prepared.find((x) => x.onchainId === onchainId)!;
    const address = this.marketAddressFor(onchainId);
    this.markets.set(address, { address, resolved: false, winningSide: null, endTs: Math.floor(p.endTs.getTime() / 1000), hasLiquidity: false, yesPrice: NaN, reserveYes: 0, reserveNo: 0, lEff: 0, poolValue: 0 });
    return `CreatorSig${onchainId}`.padEnd(88, "1");
  }
  /** "preflight": the RPC refuses the signed tx (e.g. the key has no SOL). "dropped": sent but never lands. */
  failResolve: "preflight" | "dropped" | null = null;
  async resolveBinaryMarket(p: { address: string; side: "YES" | "NO" }, onSigned: (s: string) => Promise<void>) {
    const m = this.markets.get(p.address);
    if (!m) throw new Error("market not found on-chain");
    if (m.resolved) return { signature: null };
    if (this.clock().getTime() / 1000 < m.endTs) throw new Error("MarketNotExpired");
    const sig = `ResolveSig${p.address.slice(6)}`.padEnd(88, "1"); // unique per market
    await onSigned(sig);
    if (this.failResolve === "preflight")
      throw Object.assign(new Error("send failed: Simulation failed. \nMessage: Transaction simulation failed: Transaction results in an account (0) with insufficient funds for rent. \nLogs: \n[]. \nCatch the `SendTransactionError` and call `getLogs()` on it for full details."), { broadcast: false });
    if (this.failResolve === "dropped") throw new Error("Transaction was not confirmed in 30.00 seconds");
    m.resolved = true;
    m.winningSide = p.side;
    return { signature: sig };
  }
  async fetchMarket(address: string) { return this.markets.get(address) ?? null; }
  /** Tests register the on-chain outcome of a user transaction before submitting it. */
  setTx(signature: string, r: UserTxResult) { this.txs.set(signature, r); }
  async verifyUserTx(signature: string): Promise<UserTxResult> {
    return this.txs.get(signature) ?? { status: "PENDING" };
  }
  setPool(address: string, yesPrice: number, poolValue: number) {
    const m = this.markets.get(address)!;
    Object.assign(m, { hasLiquidity: true, yesPrice, poolValue, reserveYes: 1, reserveNo: 1, lEff: 1 });
  }
  /** Tests set what a wallet holds on a market ("owner:market" → shares). */
  holdings = new Map<string, { yes: bigint; no: bigint }>();
  async readHoldings(p: { owner: string; market: string }) { return this.holdings.get(`${p.owner}:${p.market}`) ?? { yes: 0n, no: 0n }; }
  explorerTxUrl(sig: string) { return `https://solscan.io/tx/${sig}?cluster=devnet`; }

  // ── Stake pools ──
  pools = new Map<string, OnchainStakePool>();
  /** "owner:pool" → stake. */
  stakes = new Map<string, { yes: bigint; no: bigint }>();
  failNextLaunch = false;
  stakePoolAddressFor(id: bigint) { return `Pool${id.toString().padStart(40, "1")}`; }
  private newPool(id: bigint, commitEnd: Date, marketEnd: Date): OnchainStakePool {
    return {
      address: this.stakePoolAddressFor(id), commitEndTs: Math.floor(commitEnd.getTime() / 1000), marketEndTs: Math.floor(marketEnd.getTime() / 1000),
      yesTotal: 0n, noTotal: 0n, stakers: 0, minTotal: 2_000_000n, lpBps: 5000, launched: false, market: null, priceBps: 0,
      settled: false, winningSide: null, payoutPool: 0n, refunding: false, voided: false,
    };
  }
  async createStakePool(p: { onchainId: bigint; name: string; commitEnd: Date; marketEnd: Date }, onSigned: (s: string) => Promise<void>) {
    const address = this.stakePoolAddressFor(p.onchainId);
    if (this.pools.has(address)) return { address, signature: null };
    if (this.failNextCreate) { this.failNextCreate = false; throw new Error("blockhash not found"); }
    const sig = `PotSig${p.onchainId}`.padEnd(88, "1");
    await onSigned(sig);
    this.pools.set(address, this.newPool(p.onchainId, p.commitEnd, p.marketEnd));
    return { address, signature: sig };
  }
  preparedPools: { onchainId: bigint; payer: string; commitEnd: Date; marketEnd: Date }[] = [];
  async prepareCreatorPaidStakePool(p: { onchainId: bigint; name: string; commitEnd: Date; marketEnd: Date; payer: string }) {
    this.preparedPools.push(p);
    return { transaction: Buffer.from(JSON.stringify({ pool: p.onchainId.toString() })).toString("base64"), costLamports: 25_000_000, lastValidBlockHeight: 1000 };
  }
  landPreparedPool(onchainId: bigint) {
    const p = this.preparedPools.find((x) => x.onchainId === onchainId)!;
    this.pools.set(this.stakePoolAddressFor(onchainId), this.newPool(onchainId, p.commitEnd, p.marketEnd));
    return `CreatorPotSig${onchainId}`.padEnd(88, "1");
  }
  /** Plays a wallet staking (the program's bet_commit). */
  stake(pool: string, owner: string, side: "YES" | "NO", micro: bigint) {
    const v = this.pools.get(pool)!;
    if (this.clock().getTime() / 1000 >= v.commitEndTs) throw new Error("CommitPhaseClosed");
    const k = `${owner}:${pool}`;
    const cur = this.stakes.get(k) ?? { yes: 0n, no: 0n };
    if (cur.yes === 0n && cur.no === 0n) v.stakers++;
    if (side === "YES") { cur.yes += micro; v.yesTotal += micro; } else { cur.no += micro; v.noTotal += micro; }
    this.stakes.set(k, cur);
  }
  async fetchStakePool(address: string) { const v = this.pools.get(address); return v ? { ...v } : null; }
  async launchStakePool(p: { address: string; marketOnchainId: bigint }, onSigned: (s: string) => Promise<void>) {
    const v = this.pools.get(p.address);
    if (!v) throw new Error("stake pool not found on-chain");
    if (v.launched) return { market: v.market!, signature: null };
    if (this.clock().getTime() / 1000 < v.commitEndTs) throw new Error("CommitPhaseNotEnded");
    const total = v.yesTotal + v.noTotal;
    const bps = total > 0n ? Number((v.yesTotal * 10_000n) / total) : 0;
    if (v.yesTotal === 0n || v.noTotal === 0n || bps < 100 || bps > 9900) throw new Error("BetVaultInvalidOdds");
    const sig = `LaunchSig${p.marketOnchainId}`.padEnd(88, "1");
    await onSigned(sig);
    if (this.failNextLaunch) { this.failNextLaunch = false; throw Object.assign(new Error("send failed: Simulation failed. insufficient funds for rent"), { broadcast: false }); }
    const market = this.marketAddressFor(p.marketOnchainId);
    Object.assign(v, { launched: true, market, priceBps: bps });
    this.markets.set(market, { address: market, resolved: false, winningSide: null, endTs: v.marketEndTs, hasLiquidity: true, yesPrice: bps / 10_000, reserveYes: 1, reserveNo: 1, lEff: 1, poolValue: Number(total) / 2 });
    return { market, signature: sig };
  }
  async resolveStakePool(p: { address: string; side: "YES" | "NO" }, onSigned: (s: string) => Promise<void>) {
    const v = this.pools.get(p.address);
    if (!v?.launched) throw new Error("stake pool never launched a market");
    const r = await this.resolveBinaryMarket({ address: v.market!, side: p.side }, onSigned);
    await this.settleStakePool({ address: p.address });
    return r;
  }
  async settleStakePool(p: { address: string }) {
    const v = this.pools.get(p.address)!;
    const m = this.markets.get(v.market!)!;
    if (v.settled || !m.resolved) return { signature: null };
    Object.assign(v, { settled: true, winningSide: m.winningSide, payoutPool: v.yesTotal + v.noTotal });
    return { signature: `SettleSig${p.address.slice(4, 12)}`.padEnd(88, "1") };
  }
  async readStake(p: { owner: string; pool: string }) { return this.stakes.get(`${p.owner}:${p.pool}`) ?? null; }
}
