"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ChevronRight, Menu, Search } from "lucide-react";
import { NotificationBell } from "@/components/notifications/notification-bell";
import { UserMenu } from "@/components/user-menu";
import { Sidebar, type SidebarProps } from "./sidebar";

const TITLES: [RegExp, string][] = [
  [/^\/dashboard/, "Dashboard"], [/^\/discover/, "Discover"], [/^\/challenges\/new/, "New challenge"], [/^\/challenges\/[^/]+/, "Challenge"],
  [/^\/challenges/, "My challenges"], [/^\/ideas/, "Ideas"], [/^\/markets\/[^/]+/, "Market"], [/^\/markets/, "Markets"],
  [/^\/portfolio/, "Portfolio"], [/^\/communities/, "Communities"], [/^\/leaderboard/, "Leaderboard"], [/^\/notifications/, "Notifications"],
  [/^\/connected/, "Connected apps"], [/^\/settings/, "Settings"], [/^\/admin/, "Admin"], [/^\/profile/, "Profile"], [/^\/welcome/, "Welcome"],
  [/^\/rules/, "How results are decided"], [/^\/privacy/, "Privacy"], [/^\/terms/, "Terms"], [/^\/telegram/, "Telegram"], [/^\/$/, "Home"],
];

/** Signed-in layout: sidebar navigation + top bar (title, search, alerts, account). */
export function AppShell({ children, banner, footer, ...user }: Omit<SidebarProps, "open" | "onClose"> & { children: ReactNode; banner: ReactNode; footer: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const title = TITLES.find(([re]) => re.test(pathname))?.[1] ?? "GoalFi";
  return (
    <div className="min-h-dvh lg:p-4">
      <div aria-hidden className="backdrop-cap hidden lg:block" />
      <Sidebar {...user} open={open} onClose={() => setOpen(false)} />
      <div className="glass flex min-h-dvh flex-col max-lg:border-0 max-lg:shadow-none lg:ml-[17rem] lg:min-h-[calc(100dvh-2rem)] lg:rounded-2xl">
        {banner}
        <header className="sticky top-0 z-30 border-b bg-[var(--panel)] backdrop-blur-xl lg:top-4 lg:rounded-t-2xl">
          <div className="flex h-16 items-center gap-3 px-4 sm:px-6">
            <button className="grid size-9 place-items-center rounded-lg border border-card-border bg-card/80 lg:hidden" onClick={() => setOpen(true)} aria-label="Open menu"><Menu className="size-4" /></button>
            <nav className="hidden min-w-0 items-center gap-1.5 text-sm sm:flex" aria-label="Breadcrumb">
              <Link href="/dashboard" className="text-muted-foreground hover:text-foreground">GoalFi</Link>
              <ChevronRight className="size-3.5 text-muted-foreground" />
              <span className="truncate font-medium">{title}</span>
            </nav>
            <span className="truncate font-semibold sm:hidden">{title}</span>
            <form className="ml-auto hidden w-full max-w-xs md:block" role="search"
              onSubmit={(e) => { e.preventDefault(); const q = new FormData(e.currentTarget).get("q"); router.push(`/discover${q ? `?q=${encodeURIComponent(String(q))}` : ""}`); }}>
              <label className="relative block">
                <span className="sr-only">Search challenges</span>
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <input name="q" placeholder="Search challenges…" className="h-9 w-full rounded-lg border border-card-border bg-card/80 pl-9 pr-3 text-sm outline-none focus:border-primary/50" />
              </label>
            </form>
            <div className="ml-auto flex items-center gap-2 md:ml-0">
              <NotificationBell />
              <UserMenu username={user.username} displayName={user.displayName} isAdmin={user.isAdmin} />
            </div>
          </div>
        </header>
        <main className="flex-1">{children}</main>
        {footer}
      </div>
    </div>
  );
}
