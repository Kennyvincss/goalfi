import { markNotificationsRead } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, route } from "@/lib/server/api";
import { services } from "@/lib/server/services";

/** Mark notifications read: `{ ids: [...] }` or `{ all: true }`. */
export const POST = route(async (req) => {
  const user = await requireUser();
  return json(await markNotificationsRead(services(), user.id, await req.json().catch(() => null)));
});
