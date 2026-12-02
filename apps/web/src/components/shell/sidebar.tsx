"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import {
  Bell, Compass, LayoutDashboard, Lightbulb, LineChart, Plus, Settings, ShieldCheck, Target, Trophy, Users, Wallet, Watch, X,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

interface NavItem { href: string; label: string; icon: LucideIcon }

const SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: "Overview",
    items: [
      { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
      { href: "/discover", label: "Discover", icon: Compass },
      { href: "/challenges", label: "My challenges", icon: Target },
      { href: "/ideas", label: "Ideas", icon: Lightbulb },
      { href: "/markets", label: "Markets", icon: LineChart },
      { href: "/portfolio", label: "Portfolio", icon: Wallet },
    ],
  },
  {
    title: "Community",
    items: [
      { href: "/communities", label: "Communities", icon: Users },
      { href: "/leaderboard", label: "Leaderboard", icon: Trophy },
    ],
  },
  {
    title: "Account",
    items: [
      { href: "/notifications", label: "Notifications", icon: Bell },
      { href: "/connected", label: "Connected apps", icon: Watch },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

const isActive = (pathname: string, href: string) => pathname === href || (href !== "/" && pathname.startsWith(href + "/")) || (href === "/challenges" && pathname === "/challenges");

export interface SidebarProps {
  username: string;
  displayName: string | null;
  reputation: number;
  isAdmin: boolean;
  network: "devnet" | "mainnet-beta";
  /** Mobile drawer state (ignored on large screens, where the sidebar is always shown). */
  open?: boolean;
  onClose?: () => void;
}

export function Sidebar({ username, displayName, reputation, isAdmin, network, open = false, onClose }: SidebarProps) {
  const pathname = usePathname();
  const sections = isAdmin ? [...SECTIONS.slice(0, 2), { ...SECTIONS[2]!, items: [...SECTIONS[2]!.items, { href: "/admin", label: "Admin", icon: ShieldCheck }] }] : SECTIONS;
  return (
    <>
      {open && <div className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[1px] lg:hidden" onClick={onClose} aria-hidden />}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-64 flex-col border-r bg-sidebar/95 backdrop-blur transition-transform lg:translate-x-0",
          open ? "translate-x-0 shadow-2xl" : "-translate-x-full",
        )}
        aria-label="Main"
      >
        <div className="flex h-16 items-center justify-between px-5">
          <Link href="/dashboard" className="flex items-center gap-2 font-semibold tracking-tight" onClick={onClose}>
            <Image src="/brand/logo-tile.png" alt="" width={32} height={32} className="size-8 rounded-lg" priority />
            <span className="text-lg">GoalFi</span>
          </Link>
          <button className="grid size-8 place-items-center rounded-md hover:bg-muted lg:hidden" onClick={onClose} aria-label="Close menu"><X className="size-4" /></button>
        </div>

        <div className="px-4">
          <Link href="/challenges/new" onClick={onClose}
            className="flex items-center gap-2 rounded-xl border bg-card px-3 py-2.5 text-sm font-medium shadow-xs transition-colors hover:border-primary/40 hover:text-primary">
            <span className="grid size-6 place-items-center rounded-md bg-primary text-primary-foreground"><Plus className="size-4" /></span>
            New challenge
          </Link>
        </div>

        <nav className="mt-4 flex-1 space-y-5 overflow-y-auto px-3 pb-4">
          {sections.map((s) => (
            <div key={s.title}>
              <div className="px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">{s.title}</div>
              <ul className="space-y-0.5">
                {s.items.map((it) => {
                  const active = isActive(pathname, it.href);
                  return (
                    <li key={it.href}>
                      <Link href={it.href} onClick={onClose} aria-current={active ? "page" : undefined}
                        className={cn(
                          "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                          active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        )}>
                        <it.icon className={cn("size-4", active && "text-primary")} />
                        {it.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <div className="space-y-3 border-t p-4">
          <div className={cn("rounded-xl px-3 py-2 text-xs", network === "mainnet-beta" ? "bg-accent text-accent-foreground" : "bg-warning/15 text-foreground")}>
            <div className="font-semibold">{network === "mainnet-beta" ? "Solana mainnet" : "Solana devnet"}</div>
            <div className="text-muted-foreground">{network === "mainnet-beta" ? "Real USDC. Trade responsibly." : "Test tokens, no real money."}</div>
          </div>
          <Link href={`/profile/${username}`} onClick={onClose} className="flex items-center gap-3 rounded-xl p-1.5 hover:bg-muted">
            <span className="grid size-9 place-items-center rounded-full bg-gradient-to-br from-primary to-fuchsia-500 text-sm font-semibold text-white">
              {(displayName ?? username).slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{displayName ?? username}</span>
              <span className="block truncate text-xs text-muted-foreground">⭐ {reputation} reputation</span>
            </span>
          </Link>
        </div>
      </aside>
    </>
  );
}
