import { confirmMarketCreation } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

type Ctx = { params: Promise<{ id: string }> };

/** Creator-paid setup: the creator's wallet sent the transaction; record the market once Solana has it. */
export const POST = route<Ctx>(async (req, { params }) => {
  const user = await requireUser();
  await rateLimit(`market-confirm:${user.id}`, 60, 600);
  const m = await confirmMarketCreation(services(), actorOf(user), (await params).id, await req.json().catch(() => null));
  return json({ status: m.status, marketAddress: m.marketAddress });
});
