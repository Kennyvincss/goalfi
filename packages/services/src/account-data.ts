import { randomBytes } from "node:crypto";
import { z } from "zod";
import { link, type Actor, type ServiceContext } from "./context";
import { conflict, forbidden, invalid, notFound } from "./errors";
import { audit } from "./audit";
import { notify } from "./notifications";

/** Everything GoalFi stores about a user, as one JSON document (connected-account tokens and password excluded). */
export async function exportAccountData(ctx: ServiceContext, userId: string) {
  const db = ctx.db;
  const user = await db.user.findUnique({ where: { id: userId }, omit: { passwordHash: true } });
  if (!user || user.deletedAt) throw notFound("Account not found");
  const [
    memberships, challengesCreated, roles, participations, evidence, verifications, disputes,
    transactions, positions, reputation, streaks, notifications, notificationPrefs, connectedAccounts, activityDaily, activityEvents,
  ] = await Promise.all([
    db.communityMember.findMany({ where: { userId }, include: { community: { select: { name: true, slug: true } } } }),
    db.challenge.findMany({ where: { creatorId: userId }, select: { id: true, slug: true, title: true, status: true, outcome: true, startDate: true, endDate: true, createdAt: true } }),
    db.challengeRole.findMany({ where: { userId }, include: { challenge: { select: { slug: true, title: true } } } }),
    db.participant.findMany({ where: { userId }, include: { challenge: { select: { slug: true, title: true } } } }),
    db.evidence.findMany({ where: { userId }, include: { files: { select: { mimeType: true, sizeBytes: true, sha256: true, createdAt: true } } } }),
    db.verification.findMany({ where: { verifierId: userId } }),
    db.dispute.findMany({ where: { userId } }),
    db.transaction.findMany({ where: { userId } }),
    db.position.findMany({ where: { userId } }),
    db.reputationEvent.findMany({ where: { userId } }),
    db.streak.findMany({ where: { userId } }),
    db.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 1000 }),
    db.notificationPreference.findMany({ where: { userId } }),
    db.connectedAccount.findMany({ where: { userId }, omit: { accessTokenEnc: true, refreshTokenEnc: true } }),
    db.activityDaily.findMany({ where: { userId }, orderBy: { date: "asc" } }),
    db.activityEvent.findMany({ where: { userId }, orderBy: { occurredAt: "asc" } }),
  ]);
  return {
    exportedAt: ctx.now().toISOString(),
    note: "Everything GoalFi stores about your account. Trades also exist publicly on the Solana blockchain.",
    profile: user,
    memberships, challengesCreated, roles, participations, evidence, verifications, disputes,
    transactions, positions, reputation, streaks, notifications, notificationPrefs, connectedAccounts, activityDaily, activityEvents,
  };
}

const UNFINISHED = ["PENDING_MARKET", "UPCOMING", "ACTIVE", "IN_REVIEW", "RESOLVING"] as const;

const DeleteSchema = z.object({ confirmUsername: z.string().trim().min(1) });

/**
 * Delete an account. Personal details, connected accounts, synced activity, uploaded files and
 * notifications are erased. Records other people rely on (trades on settled markets, verification
 * decisions, reputation and the audit log) stay, attached to an anonymous "deleted_…" name.
 */
export async function deleteAccount(ctx: ServiceContext, actor: Actor, raw: unknown) {
  const p = DeleteSchema.safeParse(raw);
  if (!p.success) throw invalid("Validation failed", z.flattenError(p.error).fieldErrors);
  const user = await ctx.db.user.findUnique({ where: { id: actor.id } });
  if (!user || user.deletedAt) throw notFound("Account not found");
  if (p.data.confirmUsername.replace(/^@/, "").toLowerCase() !== user.username.toLowerCase())
    throw invalid("Type your username exactly to confirm", { confirmUsername: ["Doesn’t match your username"] });
  if (user.role === "PLATFORM_ADMIN")
    throw forbidden("Platform admins can’t delete their account here. Remove your admin role first (see the deployment guide), then try again.");
  const running = await ctx.db.challenge.findMany({ where: { creatorId: user.id, status: { in: [...UNFINISHED] } }, select: { title: true } });
  if (running.length)
    throw conflict(`You still run ${running.length} unfinished challenge${running.length === 1 ? "" : "s"} (${running.map((c) => `“${c.title}”`).join(", ")}). Wait until they’re settled, then delete your account.`);

  // Tell hosts of unfinished challenges that a verifier / co-admin left, while the name is still known.
  const roles = await ctx.db.challengeRole.findMany({
    where: { userId: user.id, challenge: { status: { in: [...UNFINISHED] } } },
    include: { challenge: { select: { id: true, slug: true, title: true, creatorId: true } } },
  });
  for (const r of roles)
    await notify(ctx.db, [r.challenge.creatorId], {
      type: "MARKET_UPDATE", link: link(ctx, `/challenges/${r.challenge.slug}`), dedupKey: `ROLE_LEFT:${r.id}`,
      message: `@${user.username} deleted their account and is no longer a ${r.role === "ADMIN" ? "co-admin" : "verifier"} of “${r.challenge.title}”.`,
    });

  // Uploaded evidence files: erase objects no other submission shares (keys are content-addressed).
  const files = await ctx.db.evidenceFile.findMany({ where: { evidence: { userId: user.id } }, select: { id: true, storageKey: true } });
  await ctx.db.evidenceFile.deleteMany({ where: { id: { in: files.map((f) => f.id) } } });
  for (const key of new Set(files.map((f) => f.storageKey))) {
    if (await ctx.db.evidenceFile.count({ where: { storageKey: key } })) continue;
    await ctx.storage.remove?.(key).catch((e) => console.error("[delete account] storage:", (e as Error).message));
  }

  const now = ctx.now();
  const anon = `deleted_${randomBytes(4).toString("hex")}`;
  await ctx.db.$transaction(async (tx) => {
    await tx.challengeRole.deleteMany({ where: { id: { in: roles.map((r) => r.id) } } });
    await tx.participant.updateMany({ where: { userId: user.id, challenge: { status: { in: [...UNFINISHED] } } }, data: { status: "WITHDRAWN" } });
    await tx.evidence.updateMany({ where: { userId: user.id }, data: { description: "[deleted]", links: [] } });
    await tx.challenge.deleteMany({ where: { creatorId: user.id, status: "DRAFT" } });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.walletNonce.deleteMany({ where: { userId: user.id } });
    await tx.telegramLinkCode.deleteMany({ where: { userId: user.id } });
    await tx.connectedAccount.deleteMany({ where: { userId: user.id } });
    await tx.activityDaily.deleteMany({ where: { userId: user.id } });
    await tx.activityEvent.deleteMany({ where: { userId: user.id } });
    await tx.notification.deleteMany({ where: { userId: user.id } });
    await tx.notificationPreference.deleteMany({ where: { userId: user.id } });
    await tx.pushSubscription.deleteMany({ where: { userId: user.id } });
    await tx.communityMember.deleteMany({ where: { userId: user.id } });
    await tx.user.update({
      where: { id: user.id },
      data: {
        username: anon, displayName: null, email: null, passwordHash: null, telegramId: null, telegramUsername: null,
        walletAddress: null, walletLinkedAt: null, avatarUrl: null, bio: null, deletedAt: now, suspendedAt: now,
      },
    });
  });
  await audit(ctx.db, user.id, "user.deleted", "User", user.id, { anonymizedAs: anon });
  return { username: anon };
}
