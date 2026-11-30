import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@goalfi/db";
import {
  alertsTick,
  assertNotPaused,
  autoSettleTick,
  confirmChallenge,
  createChallenge,
  decideOverride,
  deleteAccount,
  exportAccountData,
  joinChallenge,
  resolveChallenge,
  setEmergencyStop,
  submitEvidence,
  type Actor,
  type AlertConfig,
} from "../index";
import { makeCtx, makeUser, resetDb, type MemoryStorage } from "./helpers";

const DAY = 86_400_000, HOUR = 3_600_000;
const png = (s: string) => ({ name: `${s}.png`, mimeType: "image/png", bytes: new TextEncoder().encode(`png-${s}`) });

describe("launch safety", () => {
  const { ctx, gateway, clock, advance } = makeCtx(new Date());
  const emails: { to: string[]; subject: string }[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    emails.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  };
  const alerts: AlertConfig = { email: { apiKey: "re_test", to: ["ops@example.com"], from: "GoalFi <a@example.com>" } };
  let admin1: Actor, admin2: Actor, host: Actor, verifier: Actor, runner: Actor;

  beforeAll(async () => {
    await resetDb();
    admin1 = await makeUser("adm1", { role: "PLATFORM_ADMIN" });
    admin2 = await makeUser("adm2", { role: "PLATFORM_ADMIN" });
    host = await makeUser("host");
    verifier = await makeUser("veri");
    runner = await makeUser("runr");
  });
  afterAll(() => prisma.$disconnect());

  const input = (over: Record<string, unknown> = {}) => ({
    title: "Run 10 km", description: "Run 10 km before the end date.", categorySlug: "fitness",
    rules: "Upload a screenshot.", successCriteria: "Someone runs 10 km.",
    successRule: { type: "individual_threshold", unit: "km", threshold: 10, minParticipants: 1 },
    evidenceReq: "Screenshot", kind: "GROUP", visibility: "PUBLIC", recurrence: "NONE",
    startDate: clock.now, endDate: new Date(clock.now.getTime() + DAY),
    requiredApprovals: 1, disputeWindowHours: 1, verifierUsernames: [verifier.username], adminUsernames: [],
    marketQuestion: "Will someone run 10 km?", market: { type: "BINARY", initialPriceBps: 5000, initialLiquidityUsdc: 50 }, ...over,
  });
  /** A challenge with a market that has ended with no evidence: the computed outcome is NO. */
  async function endedWithMarket(fundedUsdc: number) {
    const c = await createChallenge(ctx, host, input({ title: `Run 10 km ${fundedUsdc}` }));
    await confirmChallenge(ctx, host, c.id);
    await prisma.market.update({ where: { challengeId: c.id }, data: { status: "CLOSED", fundedAmount: BigInt(fundedUsdc * 1_000_000) } });
    await prisma.challenge.update({ where: { id: c.id }, data: { status: "IN_REVIEW", startDate: new Date(clock.now.getTime() - 2 * DAY), endDate: new Date(clock.now.getTime() - HOUR), autoSettle: true } });
    const m = await prisma.market.update({ where: { challengeId: c.id }, data: { endTs: new Date(clock.now.getTime() - HOUR) } });
    gateway.markets.get(m.marketAddress!)!.endTs = Math.floor((clock.now.getTime() - HOUR) / 1000);
    return c;
  }

  it("emergency stop pauses new markets and settlement, alerts the other admins, and can be lifted", async () => {
    await expect(setEmergencyStop(ctx, host, { paused: true, reason: "testing" }, alerts)).rejects.toMatchObject({ status: 403 });
    await expect(setEmergencyStop(ctx, admin1, { paused: true, reason: "" }, alerts)).rejects.toMatchObject({ status: 422 });
    await setEmergencyStop(ctx, admin1, { paused: true, reason: "suspicious trades" }, alerts);
    await expect(assertNotPaused(ctx, "Trading")).rejects.toThrow(/emergency stop \(suspicious trades\)/);

    const draft = await createChallenge(ctx, host, input());
    await expect(confirmChallenge(ctx, host, draft.id)).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/Creating markets is paused/) });
    expect(await prisma.market.count({ where: { challengeId: draft.id } })).toBe(0);
    expect(await prisma.challenge.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "DRAFT" });
    expect(await autoSettleTick(ctx)).toMatchObject({ paused: true, settled: 0 });

    expect(await prisma.notification.count({ where: { type: "ADMIN_ALERT", userId: admin2.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { type: "ADMIN_ALERT", userId: admin1.id } })).toBe(0); // they did it themselves
    expect(await prisma.auditLog.count({ where: { action: "platform.emergency_stop" } })).toBe(1);

    await setEmergencyStop(ctx, admin1, { paused: false }, alerts);
    await expect(assertNotPaused(ctx, "Trading")).resolves.toBeUndefined();
    await expect(confirmChallenge(ctx, host, draft.id)).resolves.toBeTruthy();
  });

  it("overriding a market above the threshold needs a second platform admin", async () => {
    const c = await endedWithMarket(150);
    const pending = await resolveChallenge(ctx, admin1, c.id, { outcome: "YES", confirm: true, overrideReason: "Screenshot was lost in an outage" }, alerts);
    expect(pending.pendingOverrideId).toBeTruthy();
    expect(pending.status).toBe("IN_REVIEW");
    expect(await prisma.notification.count({ where: { type: "ADMIN_ALERT", userId: admin2.id, dedupKey: { startsWith: "ALERT:OVERRIDE_REQUESTED" } } })).toBe(1);

    // Nothing settles while it waits: not the admin button, not auto-settlement.
    await expect(resolveChallenge(ctx, admin1, c.id, { outcome: "NO", confirm: true }, alerts)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/waiting for a second/) });
    await autoSettleTick(ctx);
    expect((await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("IN_REVIEW");

    await expect(decideOverride(ctx, admin1, pending.pendingOverrideId!, { action: "approve" })).rejects.toMatchObject({ status: 403 });
    await expect(decideOverride(ctx, host, pending.pendingOverrideId!, { action: "approve" })).rejects.toMatchObject({ status: 403 });
    const ok = await decideOverride(ctx, admin2, pending.pendingOverrideId!, { action: "approve", note: "Checked the gym log" });
    expect(ok).toMatchObject({ status: "APPROVED", decidedById: admin2.id });
    expect(await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ status: "RESOLVED", outcome: "YES", resolvedById: admin2.id });
    expect(await prisma.auditLog.count({ where: { entityId: c.id, action: { in: ["challenge.override_requested", "challenge.override_approved"] } } })).toBe(2);
    await expect(decideOverride(ctx, admin2, pending.pendingOverrideId!, { action: "reject" })).rejects.toMatchObject({ status: 409 });
  });

  it("a rejected override lets the challenge settle normally; small markets override at once", async () => {
    const c = await endedWithMarket(500);
    const p = await resolveChallenge(ctx, admin1, c.id, { outcome: "YES", confirm: true, overrideReason: "I think the evidence is wrong" }, alerts);
    await decideOverride(ctx, admin2, p.pendingOverrideId!, { action: "reject", note: "Evidence is fine" });
    expect(await prisma.notification.count({ where: { userId: admin1.id, dedupKey: `OVERRIDE_DECIDED:${p.pendingOverrideId}` } })).toBe(1);
    await autoSettleTick(ctx);
    expect(await prisma.challenge.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ status: "RESOLVED", outcome: "NO" });

    const small = await endedWithMarket(20);
    const done = await resolveChallenge(ctx, admin1, small.id, { outcome: "YES", confirm: true, overrideReason: "Small market, clear mistake" }, alerts);
    expect(done).toMatchObject({ status: "RESOLVED", outcome: "YES" });
    expect(done.pendingOverrideId).toBeUndefined();
  });

  it("alerts admins once per problem, by notification and email", async () => {
    emails.length = 0;
    const c = await prisma.challenge.findFirstOrThrow({ where: { status: "PENDING_MARKET" } }).catch(() => null)
      ?? await prisma.challenge.findFirstOrThrow({ where: { status: { not: "RESOLVED" } } });
    await prisma.auditLog.create({ data: { action: "challenge.auto_resolve_failed", entityType: "Challenge", entityId: c.id, metadata: { error: "RPC timeout" } } });
    const m = await prisma.market.create({
      data: { challengeId: (await createChallenge(ctx, host, input({ title: "Broken market", market: { type: "NONE" } }))).id, cluster: "DEVNET", programId: "p", collateralMint: "m", marketType: "BINARY", onchainId: "999", authority: "a", initialPriceBps: 5000, endTs: new Date(clock.now.getTime() + DAY), status: "CREATING", lastError: "Blockhash not found" },
    });
    (ctx.gateway as { authorityLamports?: () => Promise<number> }).authorityLamports = async () => 50_000_000;
    const first = await alertsTick(ctx, alerts, fakeFetch);
    expect(first.sent).toBe(3);
    expect(emails.map((e) => e.subject).sort()).toEqual(["GoalFi: automatic settlement failed", "GoalFi: market creation failed", "GoalFi: market key low on SOL"]);
    expect(emails[0]!.to).toEqual(["ops@example.com"]);
    expect(await prisma.notification.count({ where: { type: "ADMIN_ALERT", userId: admin1.id, dedupKey: `ALERT:MARKET_CREATE_FAILED:${m.id}` } })).toBe(1);
    expect((await alertsTick(ctx, alerts, fakeFetch)).sent).toBe(0); // nothing new
    expect(emails).toHaveLength(3);
    delete (ctx.gateway as { authorityLamports?: unknown }).authorityLamports;
  });

  it("exports a user's data without secrets", async () => {
    await prisma.user.update({ where: { id: runner.id }, data: { passwordHash: "secret-hash", email: "runner@example.com" } });
    const data = await exportAccountData(ctx, runner.id);
    expect(data.profile).toMatchObject({ username: runner.username, email: "runner@example.com" });
    expect(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("secret-hash");
  });

  it("deletes an account: personal data and files erased, shared records kept anonymously", async () => {
    const c = await createChallenge(ctx, host, input({ title: "No-market run", market: { type: "NONE" }, verifierUsernames: [runner.username, verifier.username] }));
    await confirmChallenge(ctx, host, c.id);
    await prisma.challenge.update({ where: { id: c.id }, data: { status: "ACTIVE" } });
    const quitter = await makeUser("quit");
    await joinChallenge(ctx, quitter, c.id);
    const ev = await submitEvidence(ctx, quitter, c.id, { description: "Ran 12 km along the river", progressValue: 12 }, [png("quit-run")]);
    const key = (await prisma.evidenceFile.findFirstOrThrow({ where: { evidenceId: ev.id } })).storageKey;
    expect(await (ctx.storage as MemoryStorage).get(key)).not.toBeNull();
    await prisma.session.create({ data: { userId: quitter.id, tokenHash: "h-quit", expiresAt: new Date(clock.now.getTime() + DAY) } });

    await expect(deleteAccount(ctx, quitter, { confirmUsername: "someone-else" })).rejects.toMatchObject({ status: 422 });
    await expect(deleteAccount(ctx, admin1, { confirmUsername: admin1.username })).rejects.toMatchObject({ status: 403 });
    await expect(deleteAccount(ctx, host, { confirmUsername: host.username })).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/unfinished challenge/) });

    const { username } = await deleteAccount(ctx, quitter, { confirmUsername: `@${quitter.username.toUpperCase()}` });
    expect(username).toMatch(/^deleted_[0-9a-f]{8}$/);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: quitter.id } });
    expect(u).toMatchObject({ username, email: null, walletAddress: null, telegramId: null, passwordHash: null });
    expect(u.deletedAt).not.toBeNull();
    expect(await prisma.session.count({ where: { userId: quitter.id } })).toBe(0);
    expect(await prisma.evidence.findUniqueOrThrow({ where: { id: ev.id } })).toMatchObject({ description: "[deleted]", links: [] });
    expect(await (ctx.storage as MemoryStorage).get(key)).toBeNull();
    expect(await prisma.participant.findFirstOrThrow({ where: { userId: quitter.id } })).toMatchObject({ status: "WITHDRAWN" });
    expect(await prisma.auditLog.count({ where: { action: "user.deleted", entityId: quitter.id } })).toBe(1);
    await expect(exportAccountData(ctx, quitter.id)).rejects.toMatchObject({ status: 404 });

    // A verifier leaving tells the host.
    await deleteAccount(ctx, runner, { confirmUsername: runner.username });
    expect(await prisma.challengeRole.count({ where: { userId: runner.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: host.id, dedupKey: { startsWith: "ROLE_LEFT:" } } })).toBe(1);
    advance(0);
  });
});
