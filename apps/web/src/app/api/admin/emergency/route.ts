import { setEmergencyStop } from "@goalfi/services";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

/** Platform admins: turn the emergency stop on (with a reason) or off. */
export const POST = route(async (req) => {
  const user = await requirePlatformAdmin();
  await rateLimit(`emergency:${user.id}`, 20, 600);
  const state = await setEmergencyStop(services(), actorOf(user), await req.json().catch(() => null));
  return json({ paused: !!state, state });
});
