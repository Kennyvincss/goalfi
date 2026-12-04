import { requireView, stakePoolSummary } from "@goalfi/services";
import { getCurrentUser } from "@/lib/server/auth";
import { clientIp, json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

type Ctx = { params: Promise<{ id: string }> };

/** Live stake pool totals and the viewer's own stake (read from Solana). */
export const GET = route<Ctx>(async (req, { params }) => {
  const user = await getCurrentUser();
  await rateLimit(`stake-pool:${user?.id ?? clientIp(req)}`, 120, 600);
  const ctx = services();
  const id = (await params).id;
  const actor = user ? actorOf(user) : null;
  await requireView(ctx.db, id, actor);
  return json(await stakePoolSummary(ctx, actor, id));
});
