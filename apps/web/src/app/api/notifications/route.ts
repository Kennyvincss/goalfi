import { inbox } from "@goalfi/services";
import { requireUser } from "@/lib/server/auth";
import { json, route } from "@/lib/server/api";
import { services } from "@/lib/server/services";

/** The signed-in user's notifications (newest first) and unread count. Polled by the bell. */
export const GET = route(async (req) => {
  const user = await requireUser();
  const p = req.nextUrl.searchParams;
  const limit = Number(p.get("limit") ?? 20);
  return json(await inbox(services(), user.id, { limit: Number.isFinite(limit) ? limit : 20, before: p.get("before") ?? undefined }), {
    headers: { "cache-control": "no-store" },
  });
});
