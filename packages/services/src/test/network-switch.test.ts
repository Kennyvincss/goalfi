import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@goalfi/db";
import { autoSettleTick, chainTick, confirmChallenge, createChallenge, createMarketOnchain, joinChallenge, submitUserTransaction, type Actor } from "../index";
import { makeCtx, makeUser, resetDb } from "./helpers";

const DAY = 86_400_000, HOUR = 3_600_000;
const sig = (n: number) => `NetSwitchSig${n}`.padEnd(88, "1");

describe("switching networks (devnet → mainnet)", () => {
  const { ctx, gateway, clock } = makeCtx(new Date());
  let host: Actor, runner: Actor, admin: Actor;
  beforeAll(async () => {
    await resetDb();
    host = await makeUser("nshost");
    runner = await makeUser("nsrun", { walletAddress: "RunnerWallet11111111111111111111111111111" });
    admin = await makeUser("nsadm", { role: "PLATFORM_ADMIN" });
  });
  afterAll(() => prisma.$disconnect());
  const input = (title: string) => ({
    title, description: "Run 10 km before the end.", categorySlug: "fitness", rules: "Screenshot.", successCriteria: "Someone runs 10 km.",
    successRule: { type: "individual_threshold", unit: "km", threshold: 10, minParticipants: 1 }, evidenceReq: "Screenshot",
    kind: "GROUP", visibility: "PUBLIC", recurrence: "NONE", startDate: clock.now, endDate: new Date(clock.now.getTime() + DAY),
    requiredApprovals: 1, disputeWindowHours: 1, verifierUsernames: [admin.username], adminUsernames: [], autoSettle: true, reviewDeadlineHours: 24,
    marketQuestion: `${title}?`, market: { type: "BINARY", initialPriceBps: 5000, initialLiquidityUsdc: 20 },
  });

  it("closes the old network's unfinished markets once; challenges carry on without them", async () => {
    // On devnet: one live challenge with a trading market, one still waiting for funding, one already settled.
    const live = await createChallenge(ctx, host, input("Live devnet run"));
    await confirmChallenge(ctx, host, live.id);
    const liveMarket = await prisma.market.update({ where: { challengeId: live.id }, data: { status: "OPEN" } });
    await prisma.challenge.update({ where: { id: live.id }, data: { status: "ACTIVE" } });
    await joinChallenge(ctx, runner, live.id);
    gateway.setTx(sig(1), { status: "PENDING" } as never);
    await prisma.transaction.create({ data: { signature: sig(1), kind: "BUY_YES", marketId: liveMarket.id, userId: runner.id, status: "PENDING" } });
    const waiting = await createChallenge(ctx, host, input("Unfunded devnet run"));
    await confirmChallenge(ctx, host, waiting.id);
    const done = await createChallenge(ctx, host, input("Settled devnet run"));
    await confirmChallenge(ctx, host, done.id);
    await prisma.market.update({ where: { challengeId: done.id }, data: { status: "RESOLVED", winningOutcome: 1 } });

    // The server now trades on mainnet.
    (gateway as unknown as { cluster: string }).cluster = "MAINNET";
    const tick = await chainTick(ctx);
    expect(tick.retired).toBe(2);
    const m = (id: string) => prisma.market.findUniqueOrThrow({ where: { challengeId: id } });
    const c = (id: string) => prisma.challenge.findUniqueOrThrow({ where: { id } });
    expect(await m(live.id)).toMatchObject({ status: "FAILED", lastError: expect.stringMatching(/devnet: closed when GoalFi moved to mainnet/) });
    expect((await c(live.id)).status).toBe("ACTIVE");
    expect((await m(waiting.id)).status).toBe("FAILED");
    expect((await c(waiting.id)).status).toBe("CANCELLED");
    expect((await m(done.id)).status).toBe("RESOLVED"); // finished markets stay as history
    expect((await prisma.transaction.findUniqueOrThrow({ where: { signature: sig(1) } })).status).toBe("FAILED");
    expect(await prisma.notification.count({ where: { userId: host.id, dedupKey: { startsWith: "NETWORK_SWITCH:" } } })).toBe(2);
    expect(await prisma.notification.count({ where: { userId: admin.id, type: "ADMIN_ALERT" } })).toBe(1);
    expect((await chainTick(ctx)).retired).toBe(0); // once

    // Nothing touches the old network again.
    await expect(submitUserTransaction(ctx, runner, { signature: sig(2), marketId: liveMarket.id, kind: "BUY_YES" })).rejects.toMatchObject({ status: 409 });
    const leftover = await prisma.market.create({
      data: { challengeId: (await createChallenge(ctx, host, { ...input("Leftover"), market: { type: "NONE" } })).id, cluster: "DEVNET", programId: "p", collateralMint: "m", marketType: "BINARY", onchainId: "4242", authority: "a", initialPriceBps: 5000, endTs: new Date(clock.now.getTime() + DAY), status: "CREATING" },
    });
    await expect(createMarketOnchain(ctx, leftover.id)).rejects.toMatchObject({ status: 409 });

    // The live challenge still settles, from evidence, without calling the chain.
    clock.now = new Date(clock.now.getTime() + DAY + 3 * HOUR);
    await autoSettleTick(ctx);
    expect(await c(live.id)).toMatchObject({ status: "RESOLVED", outcome: "NO" });
    expect(gateway.markets.get(liveMarket.marketAddress!)?.resolved).toBe(false);
  });
});
