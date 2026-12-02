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
      <>
        <EmergencyBanner />
        <SiteHeader />
        <main>{children}</main>
        <SiteFooter />
      </>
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
