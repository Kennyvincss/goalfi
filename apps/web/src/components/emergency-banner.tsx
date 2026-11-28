import { connection } from "next/server";
import { emergencyState } from "@goalfi/services";
import { services } from "@/lib/server/services";

/** Site-wide notice while the emergency stop is on. Never breaks the page if the database is down. */
export async function EmergencyBanner() {
  await connection(); // always read the live state, never a build-time copy
  const s = await emergencyState(services()).catch(() => null);
  if (!s) return null;
  return (
    <div className="bg-no px-4 py-2 text-center text-sm text-white" role="alert">
      <b>GoalFi is paused for an emergency:</b> {s.reason}. Trading, new markets and settlements are on hold; claiming winnings from settled markets still works.
    </div>
  );
}
