import { pushTick, sendTestNotification } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

/** Send yourself a test notification, pushed to your devices straight away. */
export const POST = route(async () => {
  const user = await requireUser();
  await rateLimit(`notify-test:${user.id}`, 5, 600);
  const ctx = services();
  await sendTestNotification(ctx, actorOf(user));
  const push = await pushTick(ctx).catch((e) => ({ error: (e as Error).message }));
  return json({ ok: true, push });
});
