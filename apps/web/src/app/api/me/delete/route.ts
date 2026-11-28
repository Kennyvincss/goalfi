import { deleteAccount } from "@goalfi/services";
import { destroySession, requireUser } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

/** Delete the signed-in user's account (they type their username to confirm). */
export const POST = route(async (req) => {
  const user = await requireUser();
  await rateLimit(`delete:${user.id}`, 5, 3600);
  await deleteAccount(services(), actorOf(user), await req.json().catch(() => null));
  await destroySession();
  return json({ ok: true });
});
