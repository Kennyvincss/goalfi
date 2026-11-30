import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@goalfi/db";
import webpush from "web-push";
import {
  inbox,
  markNotificationsRead,
  notify,
  pushTick,
  removePushSubscription,
  savePushSubscription,
  sendTestNotification,
  vapidKeys,
  type Actor,
  type PushSender,
} from "../index";
import { makeCtx, makeUser, resetDb } from "./helpers";

const sub = (n: number) => ({ endpoint: `https://push.example.com/send/${n}`, keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" } });

describe("website notifications", () => {
  const { ctx } = makeCtx(new Date());
  let me: Actor, other: Actor;
  beforeAll(async () => {
    await resetDb();
    [me, other] = await Promise.all([makeUser("me"), makeUser("other")]);
  });
  afterAll(() => prisma.$disconnect());

  it("lists newest first with an unread count, pages, and marks read", async () => {
    for (let i = 0; i < 5; i++) {
      await notify(prisma, [me.id], { type: "MARKET_UPDATE", message: `n${i}`, dedupKey: `T:${i}` });
      await prisma.notification.updateMany({ where: { dedupKey: `T:${i}` }, data: { createdAt: new Date(Date.now() - (10 - i) * 1000) } });
    }
    await notify(prisma, [other.id], { type: "MARKET_UPDATE", message: "not mine", dedupKey: "T:other" });
    const page1 = await inbox(ctx, me.id, { limit: 3 });
    expect(page1.items.map((i) => i.message)).toEqual(["n4", "n3", "n2"]);
    expect(page1.unread).toBe(5);
    const page2 = await inbox(ctx, me.id, { limit: 3, before: page1.nextBefore! });
    expect(page2.items.map((i) => i.message)).toEqual(["n1", "n0"]);
    expect(page2.nextBefore).toBeNull();

    expect(await markNotificationsRead(ctx, me.id, { ids: [page1.items[0]!.id] })).toEqual({ unread: 4 });
    // Someone else's ids are ignored.
    const theirs = await prisma.notification.findFirstOrThrow({ where: { userId: other.id } });
    expect(await markNotificationsRead(ctx, me.id, { ids: [theirs.id] })).toEqual({ unread: 4 });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } })).readAt).toBeNull();
    expect(await markNotificationsRead(ctx, me.id, { all: true })).toEqual({ unread: 0 });
    await expect(markNotificationsRead(ctx, me.id, { ids: [] })).rejects.toMatchObject({ status: 422 });
  });

  it("generates VAPID keys once and reuses them", async () => {
    const a = await vapidKeys(ctx, {});
    const b = await vapidKeys(ctx, {});
    expect(a.publicKey).toBe(b.publicKey);
    expect(a.publicKey.length).toBeGreaterThan(80);
    expect(a.subject).toMatch(/^(mailto:|https:)/);
    expect((await vapidKeys(ctx, { VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", GOALFI_CONTACT_EMAIL: "ops@example.com" }))).toEqual({ publicKey: "pub", privateKey: "priv", subject: "mailto:ops@example.com" });
  });

  it("pushes new notifications to each subscribed device once, respecting preferences, and drops expired devices", async () => {
    await expect(savePushSubscription(ctx, me, { endpoint: "http://insecure.example.com/x", keys: sub(1).keys })).rejects.toMatchObject({ status: 422 });
    await savePushSubscription(ctx, me, sub(1), "Chrome");
    await savePushSubscription(ctx, me, sub(2), "Phone");

    const sent: { endpoint: string; body: string }[] = [];
    const sender: PushSender = async (s, payload, keys) => {
      expect(keys.publicKey).toBeTruthy();
      if (s.endpoint.endsWith("/2") && sent.length >= 2) throw Object.assign(new Error("gone"), { statusCode: 410 });
      sent.push({ endpoint: s.endpoint, body: JSON.parse(payload).body });
    };

    // Older than the subscriptions: never replayed.
    expect(await pushTick(ctx, sender)).toMatchObject({ sent: 0 });
    await sendTestNotification(ctx, me);
    expect(await pushTick(ctx, sender)).toMatchObject({ sent: 2 });
    expect(sent.map((s) => s.endpoint).sort()).toEqual([sub(1).endpoint, sub(2).endpoint]);
    expect(sent[0]!.body).toMatch(/Test notification/);
    expect(await pushTick(ctx, sender)).toMatchObject({ sent: 0 }); // not twice

    // A type turned off for the web is skipped.
    await prisma.notificationPreference.create({ data: { userId: me.id, type: "TRADE_CONFIRMED", web: false, telegram: true } });
    await notify(prisma, [me.id], { type: "TRADE_CONFIRMED", message: "trade", dedupKey: "T:trade" });
    expect(await pushTick(ctx, sender)).toMatchObject({ sent: 0, skipped: 1 });

    // An expired device is removed; the other still gets it.
    await notify(prisma, [me.id], { type: "EVIDENCE_APPROVED", message: "approved", dedupKey: "T:approved" });
    expect(await pushTick(ctx, sender)).toMatchObject({ sent: 1, expired: 1 });
    expect(await prisma.pushSubscription.count({ where: { userId: me.id } })).toBe(1);

    await removePushSubscription(ctx, other, sub(1).endpoint); // not theirs: no effect
    expect(await prisma.pushSubscription.count({ where: { userId: me.id } })).toBe(1);
    await removePushSubscription(ctx, me, sub(1).endpoint);
    expect(await prisma.pushSubscription.count({ where: { userId: me.id } })).toBe(0);
  });

  it("builds a real encrypted Web Push request with the stored keys", async () => {
    const keys = await vapidKeys(ctx, {});
    const real = webpush.generateVAPIDKeys(); // a valid browser key pair shape for p256dh
    const req = webpush.generateRequestDetails(
      { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: sub(1).keys.p256dh, auth: sub(1).keys.auth } },
      JSON.stringify({ title: "GoalFi", body: "hi" }),
      { vapidDetails: { subject: keys.subject, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 60 },
    );
    expect(req.method).toBe("POST");
    expect(req.headers.Authorization ?? req.headers.authorization).toMatch(/^vapid t=.+, k=/);
    expect(real.publicKey).toBeTruthy();
  });
});
