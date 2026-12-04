import { award, usesAppMetric, evaluateResolution, resolutionAwards, SuccessRuleSchema, verifierAwards, type ResolutionReport } from "@goalfi/core";
import { plainChainError } from "./chain-errors";
import { launchOrRefund, settleAfterResolution } from "./stake-pools";
import { z } from "zod";
import { requireView } from "./authz";
import { link, overrideApprovalUsdc, type Actor, type ServiceContext } from "./context";
import { conflict, forbidden, invalid, notFound, ServiceError } from "./errors";
import { announceToCommunity, notify } from "./notifications";
import { resolvedPost } from "./telegram-posts";
import { applyAwards } from "./reputation";
import { audit } from "./audit";
import { scanSelfBets } from "./integrity";
import { SYNC_GRACE_HOURS } from "./accounts/service";
import { assertNotPaused } from "./safety";
import { onActiveNetwork } from "./network-switch";
import { alertConfigFromEnv, sendAdminAlert, type AlertConfig } from "./alerts";
import type { Challenge } from "@goalfi/db";

/** Gather DB state for the core resolution gate (actor-independent). */
async function gatherResolutionInput(ctx: ServiceContext, challengeId: string) {
  const c = await ctx.db.challenge.findUnique({ where: { id: challengeId }, include: { market: true } });
  if (!c) throw notFound("Challenge not found");
  const evidence = await ctx.db.evidence.findMany({
    where: { challengeId },
    select: { id: true, userId: true, status: true, decidedAt: true, progressValue: true, activityDate: true, supersededBy: { select: { id: true } }, disputes: true },
  });
  const participants = await ctx.db.participant.findMany({ where: { challengeId, status: { not: "WITHDRAWN" } }, select: { userId: true } });
  const live = evidence.filter((e) => !e.supersededBy);
  const progress = participants.map((p) => ({
    userId: p.userId,
    approved: live
      .filter((e) => e.userId === p.userId && e.status === "APPROVED")
      .map((e) => ({ progressValue: e.progressValue ? Number(e.progressValue) : null, activityDate: e.activityDate?.toISOString().slice(0, 10) ?? null })),
  }));
  // A market that never made it on-chain can't block resolution forever.
  const marketUsable = c.market && !["CREATING", "FAILED"].includes(c.market.status) && onActiveNetwork(ctx, c.market);
  return {
    now: ctx.now(),
    challenge: {
      endDate: c.endDate, status: c.status, disputeWindowHours: c.disputeWindowHours, successRule: SuccessRuleSchema.parse(c.successRule),
      dataSyncUntil: usesAppMetric(c.verificationMethod) ? new Date(c.endDate.getTime() + SYNC_GRACE_HOURS * 3_600_000) : null,
    },
    marketEndTs: marketUsable ? c.market!.endTs : null,
    marketStatus: marketUsable ? c.market!.status : null,
    evidence: evidence.map((e) => ({ id: e.id, userId: e.userId, status: e.status, decidedAt: e.decidedAt, superseded: !!e.supersededBy })),
    disputes: evidence.flatMap((e) => e.disputes.map((d) => ({ evidenceId: e.id, status: d.status, resolvedAt: d.resolvedAt }))),
    progress,
  };
}

/** Run the core resolution gate for an actor (blockers + computed outcome). */
export async function resolutionReport(ctx: ServiceContext, actor: Actor, challengeId: string): Promise<ResolutionReport> {
  const a = await requireView(ctx.db, challengeId, actor);
  const input = await gatherResolutionInput(ctx, challengeId);
  return evaluateResolution({ ...input, actor: { id: actor.id, isChallengeAdmin: a.isAdmin, isPlatformAdmin: actor.role === "PLATFORM_ADMIN" } });
}

const ResolveSchema = z.object({
  outcome: z.enum(["YES", "NO"]),
  confirm: z.literal(true),
  /** Platform admins only: required when the chosen outcome differs from the computed one. */
  overrideReason: z.string().trim().min(10).max(1000).optional(),
});

/**
 * The admin confirms the final outcome → resolve on-chain (if there's a market) → finalize.
 * Order of operations guarantees nothing is marked resolved before the chain confirms.
 */
export async function resolveChallenge(
  ctx: ServiceContext, actor: Actor, challengeId: string, raw: unknown, alerts: AlertConfig = alertConfigFromEnv(),
): Promise<Challenge & { pendingOverrideId?: string }> {
  const parsed = ResolveSchema.safeParse(raw);
  if (!parsed.success) throw invalid("Validation failed", z.flattenError(parsed.error).fieldErrors);
  const a = await requireView(ctx.db, challengeId, actor);
  if (!a.isAdmin) throw forbidden("Only challenge administrators can resolve");
  const report = await resolutionReport(ctx, actor, challengeId);
  if (!report.ok) throw new ServiceError(409, "Resolution is blocked", report.blockers);
  const { outcome, overrideReason } = parsed.data;
  if (await ctx.db.overrideRequest.count({ where: { challengeId, status: "PENDING" } }))
    throw conflict("An override of this result is waiting for a second platform admin. Approve or cancel it in Admin first.");
  if (outcome !== report.proposedOutcome) {
    if (actor.role !== "PLATFORM_ADMIN" || !overrideReason)
      throw conflict(`The verified evidence gives ${report.proposedOutcome} (${report.evaluation.explanation}). Only a platform admin can override, with a reason.`);
    if (await overrideNeedsSecondAdmin(ctx, challengeId)) {
      const req = await ctx.db.overrideRequest.create({
        data: { challengeId, outcome, computed: report.proposedOutcome, reason: overrideReason, requestedById: actor.id },
      });
      await audit(ctx.db, actor.id, "challenge.override_requested", "Challenge", challengeId, { requestId: req.id, outcome, computed: report.proposedOutcome, reason: overrideReason });
      const c = await ctx.db.challenge.findUniqueOrThrow({ where: { id: challengeId } });
      await sendAdminAlert(ctx, alerts, {
        key: `OVERRIDE_REQUESTED:${req.id}`, subject: "override needs your approval", except: actor.id, path: "/admin#overrides",
        message: `@${actor.username} wants to settle “${c.title}” as ${outcome}, against the evidence (${report.proposedOutcome}). Reason: ${overrideReason}. A second admin must approve or reject it.`,
      });
      return { ...c, pendingOverrideId: req.id };
    }
  }
  return executeResolution(ctx, challengeId, outcome, actor.id, { computed: report.proposedOutcome, overrideReason: overrideReason ?? null });
}

/**
 * Lock → resolve the market on-chain (if any) → finalize. Shared by the admin button and
 * auto-settlement. Callers must have checked the resolution gate first. resolverId = null means
 * the system resolved it automatically.
 */
export async function executeResolution(
  ctx: ServiceContext,
  challengeId: string,
  outcome: "YES" | "NO",
  resolverId: string | null,
  meta: Record<string, unknown> = {},
) {
  let c = await ctx.db.challenge.findUnique({ where: { id: challengeId }, include: { market: true } });
  if (!c) throw notFound("Challenge not found");
  await assertNotPaused(ctx, "Settling challenges");
  if (c.market?.marketType === "BET_VAULT" && c.market.status === "FUNDING") {
    // Staking has closed by now: launch the pool's market (or refund it) before settling.
    await launchOrRefund(ctx, c.market.id);
    c = await ctx.db.challenge.findUniqueOrThrow({ where: { id: challengeId }, include: { market: true } });
    if (c.market?.status === "FUNDING") throw conflict("Its stake pool is still open, or its market couldn't launch yet. Try again in a few minutes.");
  }
  const m = c.market && !["CREATING", "FAILED"].includes(c.market.status) && onActiveNetwork(ctx, c.market) ? c.market : null;
  if (c.market && !m && c.market.status !== "FAILED")
    await ctx.db.market.update({ where: { id: c.market.id }, data: { status: "FAILED", lastError: onActiveNetwork(ctx, c.market) ? "Never created on-chain; resolved off-chain" : "Market on another Solana network; resolved off-chain" } });

  // Lock: only one resolver can move the challenge into RESOLVING.
  const lock = await ctx.db.challenge.updateMany({ where: { id: c.id, status: { in: ["ACTIVE", "IN_REVIEW", "UPCOMING"] } }, data: { status: "RESOLVING" } });
  if (lock.count !== 1) throw conflict("Challenge is already being resolved");
  await audit(ctx.db, resolverId, resolverId ? "challenge.resolve_started" : "challenge.auto_resolve_started", "Challenge", c.id, { outcome, ...meta } as object);

  if (m) {
    // Catch bets against oneself placed outside GoalFi with a linked wallet (before winners can claim).
    await scanSelfBets(ctx, c.id).catch((e) => console.error("[self-bet scan]", (e as Error).message));
    const gw = ctx.gateway;
    if (!gw || !m.marketAddress) {
      await ctx.db.challenge.update({ where: { id: c.id }, data: { status: "IN_REVIEW" } });
      throw new ServiceError(503, "Market resolution is not configured on this server");
    }
    await ctx.db.market.update({ where: { id: m.id }, data: { status: "RESOLVING", winningOutcome: outcome === "YES" ? 1 : 2, updatedAt: ctx.now() } });
    try {
      const onSigned = async (sig: string) => {
        await ctx.db.market.update({ where: { id: m.id }, data: { resolutionSignature: sig } });
      };
      // A stake pool's market is resolved through the pool (it is the market's authority), which also settles the pot.
      const res = m.marketType === "BET_VAULT" && m.vaultAddress
        ? await gw.resolveStakePool({ address: m.vaultAddress, side: outcome }, onSigned)
        : await gw.resolveBinaryMarket({ address: m.marketAddress, side: outcome }, onSigned);
      if (res.signature) await ctx.db.market.update({ where: { id: m.id }, data: { resolutionSignature: res.signature } });
    } catch (err) {
      const msg = plainChainError((err as Error).message, gw.authority);
      const signed = (await ctx.db.market.findUnique({ where: { id: m.id } }))?.resolutionSignature;
      // Rejected by the RPC before broadcast (e.g. the market key has no SOL): it can never land.
      const neverSent = !signed || (err as { broadcast?: boolean }).broadcast === false;
      if (neverSent) {
        // Nothing was broadcast: roll back so it can be retried.
        await ctx.db.market.update({ where: { id: m.id }, data: { status: "CLOSED", winningOutcome: null, resolutionSignature: null, lastError: msg } });
        await ctx.db.challenge.update({ where: { id: c.id }, data: { status: "IN_REVIEW" } });
      } else {
        // Broadcast but unconfirmed: stay RESOLVING; the reconciler checks chain state.
        await ctx.db.market.update({ where: { id: m.id }, data: { lastError: msg, updatedAt: ctx.now() } });
      }
      throw new ServiceError(502, `Settling on Solana failed: ${msg}`);
    }
  }
  const done = await finalizeResolution(ctx, c.id, outcome, resolverId);
  if (m?.marketType === "BET_VAULT") await settleAfterResolution(ctx, m.id);
  return done;
}

/**
 * Whether overriding this challenge's computed result needs a second platform admin: its market holds
 * at least the approval threshold (initial funding or current pool value, whichever is larger).
 */
export async function overrideNeedsSecondAdmin(ctx: ServiceContext, challengeId: string): Promise<boolean> {
  const usdc = overrideApprovalUsdc(ctx);
  if (usdc === null) return false;
  const m = await ctx.db.market.findUnique({ where: { challengeId }, select: { status: true, fundedAmount: true, liquidity: true } });
  if (!m || ["CREATING", "FAILED"].includes(m.status)) return false;
  const held = m.fundedAmount > m.liquidity ? m.fundedAmount : m.liquidity;
  return held >= BigInt(Math.round(usdc * 1_000_000));
}

/** The resolution gate evaluated by the system (for auto-settlement), not for a particular user. */
export async function systemResolutionReport(ctx: ServiceContext, challengeId: string): Promise<ResolutionReport> {
  const input = await gatherResolutionInput(ctx, challengeId);
  return evaluateResolution({ ...input, actor: { id: "system", isChallengeAdmin: true, isPlatformAdmin: false } });
}

/** Write final state, participants, reputation and notifications. Idempotent. */
export async function finalizeResolution(ctx: ServiceContext, challengeId: string, outcome: "YES" | "NO", resolverId: string | null) {
  const c = await ctx.db.challenge.findUnique({ where: { id: challengeId }, include: { market: true } });
  if (!c) throw notFound();
  if (c.status === "RESOLVED") return c;
  const report = await resolutionReportInternal(ctx, challengeId);
  const now = ctx.now();
  const participants = await ctx.db.participant.findMany({ where: { challengeId, status: { not: "WITHDRAWN" } }, select: { userId: true, betAgainstAt: true } });
  const evidence = await ctx.db.evidence.findMany({ where: { challengeId, status: { in: ["APPROVED", "REJECTED"] }, supersededBy: null }, include: { verifications: true } });

  const resolved = await ctx.db.$transaction(async (tx) => {
    const upd = await tx.challenge.updateMany({
      where: { id: challengeId, status: "RESOLVING" },
      data: { status: "RESOLVED", outcome, resolvedAt: now, resolvedById: resolverId, resultSummary: report as object },
    });
    if (upd.count !== 1) return null;
    if (c.market && c.market.status !== "FAILED")
      await tx.market.update({ where: { id: c.market.id }, data: { status: "RESOLVED", winningOutcome: outcome === "YES" ? 1 : 2, resolvedAt: now, resolvedById: resolverId } });
    const completers = new Set(report.completers);
    for (const p of participants)
      await tx.participant.update({
        where: { challengeId_userId: { challengeId, userId: p.userId } },
        data: completers.has(p.userId) ? { status: "COMPLETED", completedAt: now } : { status: "FAILED" },
      });
    await applyAwards(tx, [
      ...resolutionAwards({ challengeId, creatorId: c.creatorId, participantCount: participants.length, completers: report.completers }),
      ...evidence.flatMap((e) => verifierAwards(e.id, e.status as "APPROVED" | "REJECTED", e.verifications)),
      // Bet against yourself and then didn't complete: the pattern of a sabotaged challenge.
      ...participants.filter((p) => p.betAgainstAt && !completers.has(p.userId)).map((p) => award(p.userId, "PENALTY_SELF_BET", challengeId)),
    ]);
    return true;
  });
  if (!resolved) return ctx.db.challenge.findUniqueOrThrow({ where: { id: challengeId } });

  const url = link(ctx, `/challenges/${c.slug}`);
  await notify(ctx.db, participants.map((p) => p.userId), {
    type: "CHALLENGE_RESOLVED", message: `🏁 “${c.title}” resolved: ${outcome === "YES" ? "goal achieved" : "goal not achieved"}`, link: url, dedupKey: `RESOLVED:${c.id}`,
  });
  if (c.market) {
    const winners = await ctx.db.position.findMany({ where: { marketId: c.market.id, outcome: outcome === "YES" ? 1 : 2 }, select: { userId: true } });
    await notify(ctx.db, winners.map((w) => w.userId), {
      type: "WINNINGS_AVAILABLE", message: `💰 You hold winning ${outcome} shares in “${c.title}”. Claim your USDC.`, link: url, dedupKey: `WINNINGS:${c.id}`,
    });
  }
  await announceToCommunity(ctx.db, c.communityId, {
    ...resolvedPost(c, outcome, report.explanation, url, !!c.market && c.market.status !== "FAILED"),
    dedupKey: `ANNOUNCE_RESOLVED:${c.id}`,
  });
  return ctx.db.challenge.findUniqueOrThrow({ where: { id: challengeId } });
}

async function resolutionReportInternal(ctx: ServiceContext, challengeId: string) {
  const input = await gatherResolutionInput(ctx, challengeId);
  const e = evaluateResolution({ ...input, actor: { id: "system", isChallengeAdmin: true, isPlatformAdmin: false } }).evaluation;
  return { explanation: e.explanation, value: e.value, target: e.target, achieved: e.achieved, completers: e.completers };
}

/** Reconciler: finish resolutions whose tx was sent but not confirmed when the request ended. */
export async function reconcileResolutions(ctx: ServiceContext): Promise<number> {
  const gw = ctx.gateway;
  if (!gw) return 0;
  const stuck = await ctx.db.market.findMany({ where: { status: "RESOLVING", marketAddress: { not: null }, cluster: gw.cluster }, include: { challenge: true } });
  let done = 0;
  for (const m of stuck) {
    const state = await gw.fetchMarket(m.marketAddress!).catch(() => null);
    if (state?.resolved && m.winningOutcome && m.challenge.resolvedById === null && m.challenge.status === "RESOLVING") {
      const started = await ctx.db.auditLog.findFirst({ where: { entityId: m.challengeId, action: { in: ["challenge.resolve_started", "challenge.auto_resolve_started"] } }, orderBy: { createdAt: "desc" } });
      const resolver = started?.actorId ?? null; // null = settled automatically
      await finalizeResolution(ctx, m.challengeId, m.winningOutcome === 1 ? "YES" : "NO", resolver);
      done++;
    } else if (state && !state.resolved && m.updatedAt.getTime() < ctx.now().getTime() - RESOLVE_GIVE_UP_MS) {
      // Sent long enough ago that its blockhash has expired and it can no longer land: put it back
      // so it settles again (manually or automatically) instead of staying "resolving" forever.
      const back = await ctx.db.market.updateMany({ where: { id: m.id, status: "RESOLVING" }, data: { status: "CLOSED", winningOutcome: null, resolutionSignature: null } });
      if (back.count === 1) {
        await ctx.db.challenge.updateMany({ where: { id: m.challengeId, status: "RESOLVING" }, data: { status: "IN_REVIEW" } });
        await audit(ctx.db, null, "challenge.resolve_rolled_back", "Challenge", m.challengeId, { signature: m.resolutionSignature, lastError: m.lastError });
      }
    }
  }
  return done;
}

/** A resolution transaction's blockhash expires after about 90 seconds; after this it can't land. */
const RESOLVE_GIVE_UP_MS = 5 * 60_000;
