import { removePushSubscription, savePushSubscription, vapidKeys } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

/** The public key browsers need to subscribe to push. */
export const GET = route(async () => {
  await requireUser();
  return json({ publicKey: (await vapidKeys(services())).publicKey });
});

/** Save this device's push subscription. */
export const POST = route(async (req) => {
  const user = await requireUser();
  await rateLimit(`push-sub:${user.id}`, 20, 600);
  return json(await savePushSubscription(services(), actorOf(user), await req.json().catch(() => null), req.headers.get("user-agent")));
});

/** Stop push on this device: `{ endpoint }`. */
export const DELETE = route(async (req) => {
  const user = await requireUser();
  const body = (await req.json().catch(() => null)) as { endpoint?: unknown } | null;
  return json(await removePushSubscription(services(), actorOf(user), body?.endpoint));
});
