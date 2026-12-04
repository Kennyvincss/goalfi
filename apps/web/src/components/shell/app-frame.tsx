import type { ReactNode } from "react";
import { getCurrentUser } from "@/lib/server/auth";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { EmergencyBanner } from "@/components/emergency-banner";
import { NETWORK } from "@/lib/network";
import { AppShell } from "./app-shell";

/** Signed-in visitors get the app layout (sidebar + top bar); everyone else the public site header. */
export async function AppFrame({ children }: { children: ReactNode }) {
  const user = await getCurrentUser();
  if (!user)
    return (
      <div className="min-h-dvh lg:p-4">
        <div aria-hidden className="backdrop-cap hidden lg:block" />
        <div className="glass flex min-h-dvh flex-col max-lg:border-0 max-lg:shadow-none lg:min-h-[calc(100dvh-2rem)] lg:rounded-2xl">
          <EmergencyBanner />
          <SiteHeader />
          <main className="flex-1">{children}</main>
          <SiteFooter />
        </div>
      </div>
    );
  return (
    <AppShell
      username={user.username} displayName={user.displayName} reputation={user.reputationScore}
      isAdmin={user.role === "PLATFORM_ADMIN"} network={NETWORK}
      banner={<EmergencyBanner />} footer={<SiteFooter />}
    >
      {children}
    </AppShell>
  );
}
