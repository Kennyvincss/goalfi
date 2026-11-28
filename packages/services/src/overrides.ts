import { z } from "zod";
import { link, type Actor, type ServiceContext } from "./context";
import { conflict, forbidden, invalid, notFound, ServiceError } from "./errors";
import { audit } from "./audit";
import { notify } from "./notifications";
import { executeResolution, resolutionReport } from "./resolution";

/**
 * Second-admin approval for overriding a high-value market's computed result (see resolveChallenge).
 * The requester can cancel; any other platform admin can approve or reject.
 */
const DecisionSchema = z.object({
  action: z.enum(["approve", "reject"]),
  note: z.string().trim().max(1000).optional(),
});

export async function pendingOverrides(ctx: ServiceContext) {
  return ctx.db.overrideRequest.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    include: {
      requestedBy: { select: { username: true } },
      challenge: { select: { id: true, slug: true, title: true, market: { select: { fundedAmount: true, liquidity: true } } } },
    },
  });
}

export async function decideOverride(ctx: ServiceContext, actor: Actor, requestId: string, raw: unknown) {
  if (actor.role !== "PLATFORM_ADMIN") throw forbidden("Only platform admins can decide overrides");
  const p = DecisionSchema.safeParse(raw);
  if (!p.success) throw invalid("Validation failed", z.flattenError(p.error).fieldErrors);
  const req = await ctx.db.overrideRequest.findUnique({ where: { id: requestId }, include: { challenge: { select: { slug: true, title: true } } } });
  if (!req) throw notFound("Override request not found");
  if (req.status !== "PENDING") throw conflict("This override was already decided");
  const own = req.requestedById === actor.id;
  const url = link(ctx, `/challenges/${req.challenge.slug}`);

  if (p.data.action === "reject") {
    const status = own ? "CANCELLED" : "REJECTED";
    const upd = await ctx.db.overrideRequest.updateMany({
      where: { id: req.id, status: "PENDING" },
      data: { status, decidedById: actor.id, decidedAt: ctx.now(), decisionNote: p.data.note ?? null },
    });
    if (upd.count !== 1) throw conflict("This override was already decided");
    await audit(ctx.db, actor.id, own ? "challenge.override_cancelled" : "challenge.override_rejected", "Challenge", req.challengeId, { requestId: req.id, note: p.data.note ?? null });
    if (!own)
      await notify(ctx.db, [req.requestedById], {
        type: "ADMIN_ALERT", link: url, dedupKey: `OVERRIDE_DECIDED:${req.id}`,
        message: `@${actor.username} rejected your override of “${req.challenge.title}”${p.data.note ? `: ${p.data.note}` : ""}. It can now settle on the computed result.`,
      });
    return ctx.db.overrideRequest.findUniqueOrThrow({ where: { id: req.id } });
  }

  if (own) throw forbidden("A different platform admin must approve your override");
  const report = await resolutionReport(ctx, actor, req.challengeId);
  if (!report.ok) throw new ServiceError(409, "Resolution is blocked", report.blockers);
  const claimed = await ctx.db.overrideRequest.updateMany({
    where: { id: req.id, status: "PENDING" },
    data: { status: "APPROVED", decidedById: actor.id, decidedAt: ctx.now(), decisionNote: p.data.note ?? null },
  });
  if (claimed.count !== 1) throw conflict("This override was already decided");
  await audit(ctx.db, actor.id, "challenge.override_approved", "Challenge", req.challengeId, { requestId: req.id, note: p.data.note ?? null });
  try {
    await executeResolution(ctx, req.challengeId, req.outcome, actor.id, {
      computed: req.computed, overrideReason: req.reason, requestedById: req.requestedById, approvedById: actor.id,
    });
  } catch (e) {
    // Nothing settled (e.g. the chain rejected it): put the request back so it can be approved again.
    const c = await ctx.db.challenge.findUnique({ where: { id: req.challengeId }, select: { status: true } });
    if (c?.status !== "RESOLVED" && c?.status !== "RESOLVING")
      await ctx.db.overrideRequest.update({ where: { id: req.id }, data: { status: "PENDING", decidedById: null, decidedAt: null } });
    throw e;
  }
  await notify(ctx.db, [req.requestedById], {
    type: "ADMIN_ALERT", link: url, dedupKey: `OVERRIDE_DECIDED:${req.id}`,
    message: `@${actor.username} approved your override: “${req.challenge.title}” settled as ${req.outcome}.`,
  });
  return ctx.db.overrideRequest.findUniqueOrThrow({ where: { id: req.id } });
}
