import { exportAccountData } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { rateLimit, route } from "@/lib/server/api";
import { services } from "@/lib/server/services";

/** Download everything GoalFi stores about the signed-in user, as a JSON file. */
export const GET = route(async () => {
  const user = await requireUser();
  await rateLimit(`export:${user.id}`, 5, 3600);
  const data = await exportAccountData(services(), user.id);
  const body = JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  return new Response(body, {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="goalfi-${user.username}-${new Date().toISOString().slice(0, 10)}.json"`,
      "cache-control": "no-store",
    },
  });
});
