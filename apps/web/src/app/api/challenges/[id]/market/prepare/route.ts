import { prepareMarketCreation } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, rateLimit, route } from "@/lib/server/api";
import { actorOf, services } from "@/lib/server/services";

type Ctx = { params: Promise<{ id: string }> };

/** Creator-paid setup: a transaction (already signed by GoalFi's key) for the creator's wallet to pay for and send. */
export const POST = route<Ctx>(async (_req, { params }) => {
  const user = await requireUser();
  await rateLimit(`market-prepare:${user.id}`, 20, 600);
  return json(await prepareMarketCreation(services(), actorOf(user), (await params).id));
});
