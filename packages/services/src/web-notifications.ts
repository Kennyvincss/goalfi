import webpush from "web-push";
import { z } from "zod";
import type { Actor, ServiceContext } from "./context";
import { invalid } from "./errors";
import { notify } from "./notifications";

// ───────────────────────────── Inbox ─────────────────────────────

export interface InboxItem {
  id: string;
  type: string;
  message: string;
  link: string | null;
  read: boolean;
  createdAt: string;
}

/** Newest notifications first, plus the unread count. `before` pages backwards by notification id. */
export async function inbox(ctx: ServiceContext, userId: string, opts: { limit?: number; before?: string } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const cursor = opts.before ? await ctx.db.notification.findFirst({ where: { id: opts.before, userId }, select: { createdAt: true, id: true } }) : null;
  const [rows, unread] = await Promise.all([
    ctx.db.notification.findMany({
      where: { userId, ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}) },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      select: { id: true, type: true, message: true, link: true, readAt: true, createdAt: true },
    }),
    ctx.db.notification.count({ where: { userId, readAt: null } }),
  ]);
  const items: InboxItem[] = rows.slice(0, limit).map((n) => ({
    id: n.id, type: n.type, message: n.message, link: n.link, read: !!n.readAt, createdAt: n.createdAt.toISOString(),
  }));
  return { items, unread, nextBefore: rows.length > limit ? items.at(-1)!.id : null };
}

const ReadSchema = z.union([
  z.object({ all: z.literal(true) }),
  z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(200) }),
]);

/** Mark some (or all) of the user's notifications read. Returns the new unread count. */
export async function markNotificationsRead(ctx: ServiceContext, userId: string, raw: unknown) {
  const p = ReadSchema.safeParse(raw);
  if (!p.success) throw invalid("Validation failed", z.flattenError(p.error).fieldErrors);
  await ctx.db.notification.updateMany({
    where: { userId, readAt: null, ...("ids" in p.data ? { id: { in: p.data.ids } } : {}) },
    data: { readAt: ctx.now() },
  });
  return { unread: await ctx.db.notification.count({ where: { userId, readAt: null } }) };
}

/** A notification the user sends themselves to check that alerts reach them. */
export async function sendTestNotification(ctx: ServiceContext, actor: Actor) {
  await notify(ctx.db, [actor.id], {
    type: "MARKET_UPDATE",
    message: "🔔 Test notification: alerts are working on this device.",
    link: new URL("/notifications", ctx.appUrl).toString(),
    dedupKey: `TEST:${ctx.now().getTime()}`,
  });
}

// ───────────────────────────── Browser push (Web Push) ─────────────────────────────

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

const VAPID_SETTING = "webpush.vapid";

/**
 * VAPID keys identify GoalFi to browsers' push services. Taken from VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY
 * when set; otherwise generated once and kept in the database, so push works with no setup.
 */
export async function vapidKeys(ctx: ServiceContext, env: Record<string, string | undefined> = process.env): Promise<VapidKeys> {
  const contact = env.GOALFI_CONTACT_EMAIL?.trim();
  const subject = env.VAPID_SUBJECT?.trim() || (contact ? `mailto:${contact}` : ctx.appUrl.startsWith("https://") ? ctx.appUrl : "mailto:alerts@goalfi.invalid");
  if (env.VAPID_PUBLIC_KEY?.trim() && env.VAPID_PRIVATE_KEY?.trim())
    return { publicKey: env.VAPID_PUBLIC_KEY.trim(), privateKey: env.VAPID_PRIVATE_KEY.trim(), subject };
  const row = await ctx.db.platformSetting.findUnique({ where: { key: VAPID_SETTING } });
  if (row) return { ...(row.value as { publicKey: string; privateKey: string }), subject };
  const fresh = webpush.generateVAPIDKeys();
  // Two servers racing: the first insert wins and both use its keys.
  await ctx.db.platformSetting.create({ data: { key: VAPID_SETTING, value: { publicKey: fresh.publicKey, privateKey: fresh.privateKey } } }).catch(() => null);
  const saved = await ctx.db.platformSetting.findUniqueOrThrow({ where: { key: VAPID_SETTING } });
  return { ...(saved.value as { publicKey: string; privateKey: string }), subject };
}

const SubscriptionSchema = z.object({
  endpoint: z.string().url().max(2000).refine((u) => u.startsWith("https://"), "Push endpoints are https"),
  keys: z.object({ p256dh: z.string().min(10).max(200), auth: z.string().min(4).max(100) }),
});

/** Save this browser's push subscription for the user (re-subscribing moves it to the current user). */
export async function savePushSubscription(ctx: ServiceContext, actor: Actor, raw: unknown, userAgent?: string | null) {
  const p = SubscriptionSchema.safeParse(raw);
  if (!p.success) throw invalid("Validation failed", z.flattenError(p.error).fieldErrors);
  const { endpoint, keys } = p.data;
  const data = { userId: actor.id, p256dh: keys.p256dh, auth: keys.auth, userAgent: userAgent?.slice(0, 300) ?? null };
  await ctx.db.pushSubscription.upsert({ where: { endpoint }, update: data, create: { endpoint, ...data } });
  return { ok: true };
}

export async function removePushSubscription(ctx: ServiceContext, actor: Actor, endpoint: unknown) {
  if (typeof endpoint !== "string") throw invalid("endpoint is required");
  await ctx.db.pushSubscription.deleteMany({ where: { endpoint, userId: actor.id } });
  return { ok: true };
}

export type PushSender = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  keys: VapidKeys,
) => Promise<void>;

export const webPushSender: PushSender = async (sub, payload, keys) => {
  await webpush.sendNotification(sub, payload, {
    vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
    TTL: 3600,
    urgency: "normal",
  });
};

/** Only recent notifications are pushed, so turning push on never replays an old backlog. */
const PUSH_MAX_AGE_MS = 30 * 60_000;

/**
 * Deliver new notifications to every browser/phone the user turned push on for. Respects the
 * user's "web" preference per type. Expired subscriptions (404/410) are removed. Run by the scheduler.
 */
export async function pushTick(ctx: ServiceContext, sender: PushSender = webPushSender, batch = 100) {
  const now = ctx.now();
  const out = { sent: 0, skipped: 0, expired: 0, failed: 0 };
  const rows = await ctx.db.notification.findMany({
    where: { pushSentAt: null, createdAt: { gte: new Date(now.getTime() - PUSH_MAX_AGE_MS) }, user: { pushSubscriptions: { some: {} } } },
    orderBy: { createdAt: "asc" },
    take: batch,
    include: { user: { select: { pushSubscriptions: true, notificationPrefs: true } } },
  });
  if (rows.length === 0) return out;
  const keys = await vapidKeys(ctx);
  for (const n of rows) {
    // Claim it first, so two schedulers running at once never push twice.
    const claimed = await ctx.db.notification.updateMany({ where: { id: n.id, pushSentAt: null }, data: { pushSentAt: now } });
    if (claimed.count !== 1) continue;
    const pref = n.user.notificationPrefs.find((p) => p.type === n.type);
    if (pref && !pref.web) {
      out.skipped++;
      continue;
    }
    const payload = JSON.stringify({ title: "GoalFi", body: n.message, url: n.link ?? new URL("/notifications", ctx.appUrl).toString(), tag: n.id });
    for (const s of n.user.pushSubscriptions) {
      if (s.createdAt > n.createdAt) continue; // subscribed after this happened
      try {
        await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, keys);
        await ctx.db.pushSubscription.update({ where: { id: s.id }, data: { lastUsedAt: now } });
        out.sent++;
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          await ctx.db.pushSubscription.deleteMany({ where: { id: s.id } });
          out.expired++;
        } else {
          out.failed++;
          console.error("[push]", status ?? "", (e as Error).message.slice(0, 200));
        }
      }
    }
  }
  return out;
}
