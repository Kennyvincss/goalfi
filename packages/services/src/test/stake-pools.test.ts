import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@goalfi/db";
import {
  chainTick, confirmChallenge, confirmMarketCreation, createChallenge, executeResolution, joinChallenge, lifecycleTick,
  prepareMarketCreation, stakePoolSummary, submitUserTransaction, type Actor,
} from "../index";
import { makeCtx, makeUser, resetDb } from "./helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const USDC = 1_000_000n;

describe("stake pools: the stakers' pot is the market's liquidity", () => {
  const { ctx, gateway, clock, advance } = makeCtx(new Date());
  let host: Actor, alice: Actor, bob: Actor, carol: Actor, verifier: Actor;
  let sigN = 0;
  const sig = () => `StakeTx${++sigN}`.padEnd(88, "1");
  beforeAll(async () => {
    await resetDb();
    host = await makeUser("sphost", { walletAddress: "HostWallet1111111111111111111111111111111" });
    alice = await makeUser("spalice", { walletAddress: "AliceWallet111111111111111111111111111111" });
    bob = await makeUser("spbob", { walletAddress: "BobWallet11111111111111111111111111111111" });
    carol = await makeUser("spcarol", { walletAddress: "CarolWallet111111111111111111111111111111" });
    verifier = await makeUser("spver");
  });
  afterAll(() => prisma.$disconnect());

  const input = (title: string, stakeHours = 6, endInDays = 2) => ({
    title, description: "Run 10 km this week.", categorySlug: "fitness", rules: "Screenshot of the run.", successCriteria: "Someone runs 10 km.",
    successRule: { type: "individual_threshold", unit: "km", threshold: 10, minParticipants: 1 }, evidenceReq: "Screenshot",
    kind: "GROUP", visibility: "PUBLIC", recurrence: "NONE", startDate: new Date(clock.now.getTime() + HOUR), endDate: new Date(clock.now.getTime() + endInDays * DAY),
    requiredApprovals: 1, disputeWindowHours: 1, verifierUsernames: [verifier.username], adminUsernames: [],
    marketQuestion: `${title}?`, market: { type: "BET_VAULT", stakeHours },
  });

  /** A wallet stakes on-chain, then reports the signature to GoalFi (what the stake panel does). */
  async function stake(user: Actor, marketId: string, pool: string, side: "YES" | "NO", usdc: bigint) {
    gateway.stake(pool, user.walletAddress!, side, usdc * USDC);
    const s = sig();
    gateway.setTx(s, { status: "CONFIRMED", slot: 1, deltas: { collateral: -usdc * USDC, yes: 0n, no: 0n } });
    return submitUserTransaction(ctx, user, { signature: s, marketId, kind: "VAULT_COMMIT", outcome: side === "YES" ? 1 : 2 });
  }

  it("confirming opens the pool and publishes the challenge: the creator funds nothing", async () => {
    const c = await createChallenge(ctx, host, input("Pool happy path"));
    await confirmChallenge(ctx, host, c.id);
    const m = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    expect(m).toMatchObject({ marketType: "BET_VAULT", status: "FUNDING", marketAddress: null, authority: m.vaultAddress, liquidityTargetUsdc: 0n });
    expect(m.stakeCloseTs!.getTime()).toBe(Math.floor((clock.now.getTime() + 6 * HOUR) / 1000) * 1000);
    expect((await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("UPCOMING");
    expect(gateway.pools.get(m.vaultAddress!)).toMatchObject({ launched: false });
    expect(await prisma.notification.count({ where: { userId: host.id, dedupKey: `POOL_OPEN:${m.id}` } })).toBe(1);

    // Stakes are recorded and the totals cached. The host can't stake (flagged if their wallet does anyway).
    const t1 = await stake(alice, m.id, m.vaultAddress!, "YES", 30n);
    expect(t1).toMatchObject({ status: "CONFIRMED", kind: "VAULT_COMMIT", outcome: 1, amount: 30n * USDC });
    await stake(bob, m.id, m.vaultAddress!, "NO", 10n);
    expect(await prisma.market.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ stakeYes: 30n * USDC, stakeNo: 10n * USDC });
    const view = await stakePoolSummary(ctx, alice, c.id);
    expect(view).toMatchObject({ status: "FUNDING", yes: 30, no: 10, stakers: 2, launched: false, mine: { yes: 30, no: 0 }, blocked: { yes: null, no: null } });
    expect((await stakePoolSummary(ctx, host, c.id)).blocked.yes).toMatch(/run this challenge/);

    // Bob staked NO, so he can't join as a participant (he'd be betting against himself).
    await expect(joinChallenge(ctx, bob, c.id)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/NO stake/) });

    // Staking closes → the scheduler launches the market at the stake odds (75% YES).
    advance(6 * HOUR + 1000);
    const tick = await chainTick(ctx);
    expect(tick.stakePools).toMatchObject({ launched: 1 });
    const launched = await prisma.market.findUniqueOrThrow({ where: { id: m.id } });
    expect(launched).toMatchObject({ status: "OPEN", initialPriceBps: 7500, fundedAmount: 40n * USDC });
    expect(launched.marketAddress).toBe(gateway.marketAddressFor(BigInt(launched.stakeLaunchId!)));
    expect(await prisma.notification.count({ where: { dedupKey: `POOL_LAUNCHED:${m.id}` } })).toBe(3); // alice, bob, host
    expect(await prisma.transaction.count({ where: { marketId: m.id, kind: "VAULT_LAUNCH" } })).toBe(1);

    // The challenge ends; settling resolves the pool's market and settles the pot so YES stakers can collect.
    advance(2 * DAY);
    await lifecycleTick(ctx);
    await executeResolution(ctx, c.id, "YES", host.id);
    const done = await prisma.market.findUniqueOrThrow({ where: { id: m.id } });
    expect(done).toMatchObject({ status: "RESOLVED", winningOutcome: 1 });
    expect(done.stakeSettledAt).not.toBeNull();
    expect(gateway.pools.get(m.vaultAddress!)).toMatchObject({ settled: true, winningSide: "YES", payoutPool: 40n * USDC });
    expect(await prisma.notification.findMany({ where: { dedupKey: `POOL_WON:${m.id}` }, select: { userId: true } })).toEqual([{ userId: alice.id }]);

    const claim = sig();
    gateway.setTx(claim, { status: "CONFIRMED", slot: 2, deltas: { collateral: 40n * USDC, yes: 0n, no: 0n } });
    expect(await submitUserTransaction(ctx, alice, { signature: claim, marketId: m.id, kind: "VAULT_CLAIM" })).toMatchObject({ status: "CONFIRMED", amount: 40n * USDC });
  });

  it("a pool with only one side staked never launches: stakers take their stake back", async () => {
    const c = await createChallenge(ctx, host, input("Pool one-sided", 2));
    await confirmChallenge(ctx, host, c.id);
    const m = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    await stake(alice, m.id, m.vaultAddress!, "YES", 5n);
    advance(2 * HOUR + 1000);
    expect((await chainTick(ctx)).stakePools).toMatchObject({ refunding: 1 });
    expect(await prisma.market.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: "FAILED", lastError: expect.stringMatching(/one of the sides/) });
    expect(await prisma.notification.count({ where: { userId: alice.id, dedupKey: `POOL_REFUND:${m.id}` } })).toBe(1);

    const refund = sig();
    gateway.setTx(refund, { status: "CONFIRMED", slot: 3, deltas: { collateral: 5n * USDC, yes: 0n, no: 0n } });
    expect(await submitUserTransaction(ctx, alice, { signature: refund, marketId: m.id, kind: "VAULT_REFUND" })).toMatchObject({ status: "CONFIRMED" });

    // The challenge still settles, off-chain.
    advance(2 * DAY);
    await lifecycleTick(ctx);
    await executeResolution(ctx, c.id, "NO", host.id);
    expect((await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("RESOLVED");
  });

  it("if GoalFi's key can't pay for the launch, it says why and retries on the next tick", async () => {
    const c = await createChallenge(ctx, host, input("Pool launch retry", 1));
    await confirmChallenge(ctx, host, c.id);
    const m = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    await stake(alice, m.id, m.vaultAddress!, "YES", 2n);
    await stake(carol, m.id, m.vaultAddress!, "NO", 2n);
    advance(HOUR + 1000);
    gateway.failNextLaunch = true;
    await chainTick(ctx);
    const failed = await prisma.market.findUniqueOrThrow({ where: { id: m.id } });
    expect(failed).toMatchObject({ status: "FUNDING", lastError: expect.stringMatching(/out of SOL/) });
    const launchId = failed.stakeLaunchId;
    await chainTick(ctx);
    // Same pre-chosen market id: a retry can never create a second market.
    expect(await prisma.market.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: "OPEN", stakeLaunchId: launchId, lastError: null });
  });

  it("creator-paid: the creator's wallet creates the pool (covering its launch); GoalFi's key spends nothing up front", async () => {
    ctx.creatorPaysMarketSetup = true;
    const c = await createChallenge(ctx, host, input("Pool creator pays"));
    await confirmChallenge(ctx, host, c.id);
    const m = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    expect(m.status).toBe("CREATING");
    expect(gateway.pools.has(m.vaultAddress!)).toBe(false);
    expect((await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("PENDING_MARKET");

    const prep = await prepareMarketCreation(ctx, host, c.id);
    expect(prep).toMatchObject({ alreadyCreated: false, marketAddress: m.vaultAddress, costLamports: 25_000_000 });
    expect(gateway.preparedPools.at(-1)).toMatchObject({ onchainId: BigInt(m.onchainId), payer: host.walletAddress });
    const s = gateway.landPreparedPool(BigInt(m.onchainId));
    expect(await confirmMarketCreation(ctx, host, c.id, { signature: s })).toMatchObject({ status: "FUNDING" });
    expect((await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("UPCOMING");
    ctx.creatorPaysMarketSetup = false;
  });

});

describe("stake pool settings", () => {
  it("staking must close at least 5 minutes before the challenge ends", async () => {
    const { ctx } = makeCtx(new Date());
    const host = await makeUser("spset");
    const ver = await makeUser("spsetv");
    const now = Date.now();
    const base = {
      title: "Pool too long", description: "Run 10 km this week.", categorySlug: "fitness", rules: "Screenshot of the run.", successCriteria: "Someone runs 10 km.",
      successRule: { type: "individual_threshold", unit: "km", threshold: 10, minParticipants: 1 }, evidenceReq: "Screenshot",
      kind: "GROUP", visibility: "PUBLIC", recurrence: "NONE", startDate: new Date(now), endDate: new Date(now + 2 * DAY),
      requiredApprovals: 1, disputeWindowHours: 1, verifierUsernames: [ver.username], adminUsernames: [], marketQuestion: "Too long?",
    };
    await expect(createChallenge(ctx, host, { ...base, market: { type: "BET_VAULT", stakeHours: 72 } })).rejects.toMatchObject({ status: 422 });
    await expect(createChallenge(ctx, host, { ...base, market: { type: "BET_VAULT", stakeHours: 24 } })).resolves.toMatchObject({ status: "DRAFT" });
  });
});
