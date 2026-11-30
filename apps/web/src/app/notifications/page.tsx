import { redirect } from "next/navigation";
import { inbox } from "@goalfi/services";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getCurrentUser } from "@/lib/server/auth";
import { services } from "@/lib/server/services";
import { AlertSettings } from "@/components/notifications/alert-settings";
import { NotificationList } from "@/components/notifications/notification-list";

export const metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

export default async function Notifications() {
  const user = await getCurrentUser();
  if (!user) redirect("/login?next=/notifications");
  const first = await inbox(services(), user.id, { limit: 30 });
  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-10">
      <h1 className="text-3xl font-bold tracking-tight">Notifications</h1>
      <Card id="alerts">
        <CardHeader>
          <CardTitle>Alerts</CardTitle>
          <CardDescription>How GoalFi pings you when something happens: reviews to do, results, winnings, disputes and more.</CardDescription>
        </CardHeader>
        <CardContent><AlertSettings telegramLinked={!!user.telegramId} /></CardContent>
      </Card>
      <NotificationList initial={first} />
    </div>
  );
}
