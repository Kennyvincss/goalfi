import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@goalfi/db";
import { chainTick, confirmChallenge, confirmMarketCreation, createChallenge, prepareMarketCreation, retryMarketCreation, type Actor } from "../index";
import { makeCtx, makeUser, resetDb } from "./helpers";

const DAY = 86_400_000;

describe("creators pay their market's setup cost", () => {
  const { ctx, gateway, clock } = makeCtx(new Date());
  ctx.creatorPaysMarketSetup = true;
  let host: Actor, other: Actor, noWallet: Actor, verifier: Actor;
  beforeAll(async () => {
    await resetDb();
    host = await makeUser("cphost", { walletAddress: "HostWallet1111111111111111111111111111111" });
    other = await makeUser("cpother", { walletAddress: "OtherWallet111111111111111111111111111111" });
    noWallet = await makeUser("cpnowal");
    verifier = await makeUser("cpver");
  });
  afterAll(() => prisma.$disconnect());
  const input = (title: string) => ({
    title, description: "Run 10 km.", categorySlug: "fitness", rules: "Screenshot.", successCriteria: "Someone runs 10 km.",
    successRule: { type: "individual_threshold", unit: "km", threshold: 10, minParticipants: 1 }, evidenceReq: "Screenshot",
    kind: "GROUP", visibility: "PUBLIC", recurrence: "NONE", startDate: clock.now, endDate: new Date(clock.now.getTime() + 2 * DAY),
    requiredApprovals: 1, disputeWindowHours: 1, verifierUsernames: [verifier.username], adminUsernames: [],
    marketQuestion: `${title}?`, market: { type: "BINARY", initialPriceBps: 5000, initialLiquidityUsdc: 20 },
  });

  it("publishing doesn't spend GoalFi's SOL; the creator's wallet pays and GoalFi's key creates the market", async () => {
    const c = await createChallenge(ctx, host, input("Creator pays"));
    await confirmChallenge(ctx, host, c.id);
    const m0 = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    expect(m0.status).toBe("CREATING");
    expect(gateway.markets.size).toBe(0); // nothing created by GoalFi's key on its own

    await expect(prepareMarketCreation(ctx, other, c.id)).rejects.toMatchObject({ status: 403 });
    await expect(retryMarketCreation(ctx, host, c.id)).rejects.toMatchObject({ status: 409 });

    const prep = await prepareMarketCreation(ctx, host, c.id);
    expect(prep).toMatchObject({ alreadyCreated: false, costLamports: 19_321_280, marketAddress: gateway.marketAddressFor(BigInt(m0.onchainId)) });
    expect(gateway.prepared.at(-1)).toMatchObject({ onchainId: BigInt(m0.onchainId), payer: host.walletAddress });

    // Before the wallet has sent it, confirming is refused; once it's on Solana, the market is recorded.
    await expect(confirmMarketCreation(ctx, host, c.id, { signature: "1".repeat(88) })).rejects.toMatchObject({ status: 409 });
    const sig = gateway.landPrepared(BigInt(m0.onchainId));
    await expect(confirmMarketCreation(ctx, host, c.id, { signature: "not a signature" })).rejects.toMatchObject({ status: 422 });
    const m1 = await confirmMarketCreation(ctx, host, c.id, { signature: sig });
    expect(m1).toMatchObject({ status: "AWAITING_LIQUIDITY", creationSignature: sig });
    expect(await prisma.transaction.findUniqueOrThrow({ where: { signature: sig } })).toMatchObject({ kind: "CREATE_MARKET", userId: host.id, status: "CONFIRMED" });
    expect(await prisma.notification.count({ where: { userId: host.id, dedupKey: `MARKET_CREATED:${m0.id}` } })).toBe(1);
    await expect(prepareMarketCreation(ctx, host, c.id)).rejects.toMatchObject({ status: 409 }); // already on Solana
  });

  it("a creator without a linked wallet is asked to link one", async () => {
    const c = await createChallenge(ctx, noWallet, input("No wallet yet"));
    await confirmChallenge(ctx, noWallet, c.id);
    await expect(prepareMarketCreation(ctx, noWallet, c.id)).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/Link your Solana wallet/) });
  });

  it("the scheduler picks up a market whose confirmation never arrived", async () => {
    const c = await createChallenge(ctx, host, input("Closed the tab"));
    await confirmChallenge(ctx, host, c.id);
    const m = await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } });
    await prepareMarketCreation(ctx, host, c.id);
    gateway.landPrepared(BigInt(m.onchainId));
    const tick = await chainTick(ctx);
    expect(tick.created).toBe(1);
    expect((await prisma.market.findUniqueOrThrow({ where: { id: m.id } })).status).toBe("AWAITING_LIQUIDITY");
  });

  it("with the setting off, GoalFi's key creates markets as before", async () => {
    ctx.creatorPaysMarketSetup = false;
    const c = await createChallenge(ctx, host, input("GoalFi pays"));
    await confirmChallenge(ctx, host, c.id);
    expect((await prisma.market.findUniqueOrThrow({ where: { challengeId: c.id } })).status).toBe("AWAITING_LIQUIDITY");
    ctx.creatorPaysMarketSetup = true;
  });
});
