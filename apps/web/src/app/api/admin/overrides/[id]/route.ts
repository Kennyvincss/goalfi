import { decideOverride } from "@goalfi/services";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

type Ctx = { params: Promise<{ id: string }> };

/** Platform admins: approve or reject another admin's override (the requester can only cancel). */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requirePlatformAdmin();
  await rateLimit(`override:${user.id}`, 20, 600);
  const r = await decideOverride(services(), actorOf(user), (await params).id, await req.json().catch(() => null));
  return json({ status: r.status });
});
