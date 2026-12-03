"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, BellRing, X } from "lucide-react";
import { chime, localHref, pushState, timeAgo } from "@/lib/push-client";

interface Item { id: string; message: string; link: string | null; read: boolean; createdAt: string }

const POLL_MS = 20_000;

/** Header bell: unread count, recent notifications, and a ping (pop-up, sound, tab title) when a new one arrives. */
export function NotificationBell() {
  const router = useRouter();
  const [items, setItems] = useState<Item[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<Item | null>(null);
  const [pushOn, setPushOn] = useState<boolean | null>(null);
  const seen = useRef<Set<string> | null>(null);
  const pushOnRef = useRef(false);
  const loading = useRef(false);
  const ref = useRef<HTMLDivElement>(null);
  const baseTitle = useRef<string>("");

  const load = useCallback(async () => {
    // One check at a time, so the first check can't swallow a notification that arrives meanwhile.
    if (loading.current) return;
    loading.current = true;
    let data: { items: Item[]; unread: number } | null = null;
    try {
      const res = await fetch("/api/notifications?limit=8", { cache: "no-store" }).catch(() => null);
      if (res?.ok) data = (await res.json()) as { items: Item[]; unread: number };
    } finally {
      loading.current = false;
    }
    if (!data) return;
    setItems(data.items);
    setUnread(data.unread);
    if (seen.current === null) {
      seen.current = new Set(data.items.map((i) => i.id)); // first load: nothing to ping about
      return;
    }
    const fresh = data.items.filter((i) => !i.read && !seen.current!.has(i.id));
    data.items.forEach((i) => seen.current!.add(i.id));
    if (fresh.length === 0) return;
    setToast(fresh[0]!);
    chime();
    // Tab in the background and no push on this device: use a plain browser notification instead.
    if (document.hidden && "Notification" in window && Notification.permission === "granted" && !pushOnRef.current) {
      try {
        new Notification("GoalFi", { body: fresh[0]!.message, icon: "/icon-192.png", tag: fresh[0]!.id });
      } catch {
        /* some phones only allow notifications from the service worker */
      }
    }
    router.refresh(); // pages showing the thing that changed update too
  }, [router]);

  useEffect(() => {
    baseTitle.current = document.title.replace(/^\(\d+\+?\) /, "");
    void pushState().then((s) => { pushOnRef.current = s === "on"; setPushOn(s === "on"); });
    void load();
    const t = setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    const wake = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); };
  }, [load]);

  // Unread count in the tab title, e.g. "(3) GoalFi", kept when pages change the title.
  useEffect(() => {
    const apply = () => {
      const base = document.title.replace(/^\(\d+\+?\) /, "") || baseTitle.current;
      const want = unread > 0 ? `(${unread > 99 ? "99+" : unread}) ${base}` : base;
      if (document.title !== want) document.title = want;
    };
    apply();
    // Pages (and refreshes) replace the <title> element, so watch the whole <head>.
    const mo = new MutationObserver(apply);
    mo.observe(document.head, { childList: true, characterData: true, subtree: true });
    return () => mo.disconnect();
  }, [unread]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 8000);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  async function markRead(body: { ids: string[] } | { all: true }) {
    const res = await fetch("/api/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    if (res?.ok) setUnread(((await res.json()) as { unread: number }).unread);
    setItems((xs) => xs.map((x) => ("all" in body || body.ids.includes(x.id) ? { ...x, read: true } : x)));
  }

  function openItem(i: Item) {
    setOpen(false);
    setToast(null);
    if (!i.read) void markRead({ ids: [i.id] });
    router.push(localHref(i.link));
  }

  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen((o) => !o)} className="relative grid size-9 place-items-center rounded-full hover:bg-muted"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} aria-haspopup="menu" aria-expanded={open}>
        {unread ? <BellRing className="size-5" /> : <Bell className="size-5 text-muted-foreground" />}
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 grid h-5 min-w-5 place-items-center rounded-full bg-no px-1 text-[11px] font-semibold text-white tabular" data-testid="unread-count">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div role="menu" className="absolute right-0 z-50 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-lg border bg-card shadow-lg">
          <div className="flex items-center justify-between border-b px-3 py-2">
            <span className="text-sm font-semibold">Notifications</span>
            {unread > 0 && <button className="text-xs text-primary hover:underline" onClick={() => markRead({ all: true })}>Mark all read</button>}
          </div>
          {items.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">Nothing yet. You’ll be pinged here when something happens.</p>
          ) : (
            <ul className="max-h-96 overflow-y-auto py-1">
              {items.map((i) => (
                <li key={i.id}>
                  <button onClick={() => openItem(i)} className="flex w-full gap-2 px-3 py-2 text-left text-sm hover:bg-muted">
                    <span className={`mt-1.5 size-2 shrink-0 rounded-full ${i.read ? "bg-transparent" : "bg-primary"}`} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className={`block break-words ${i.read ? "text-muted-foreground" : ""}`}>{i.message}</span>
                      <span className="text-xs text-muted-foreground">{timeAgo(i.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center justify-between border-t px-3 py-2 text-xs">
            <Link href="/notifications" className="text-primary hover:underline" onClick={() => setOpen(false)}>See all</Link>
            {pushOn === false && <Link href="/notifications#alerts" className="text-muted-foreground hover:text-foreground" onClick={() => setOpen(false)}>Get alerts on your phone</Link>}
          </div>
        </div>
      )}

      {/* Portalled to <body>: the header's backdrop blur would otherwise pin this "fixed" pop-up inside the header, over the bell. */}
      {toast && createPortal(
        <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-50 flex w-[min(24rem,calc(100vw-2rem))] items-start gap-3 rounded-lg border bg-card p-3 shadow-xl" data-testid="notification-toast">
          <BellRing className="mt-0.5 size-5 shrink-0 text-primary" />
          <button className="min-w-0 flex-1 text-left text-sm" onClick={() => openItem(toast)}>
            <span className="block font-medium">New notification</span>
            <span className="block break-words text-muted-foreground">{toast.message}</span>
          </button>
          <button onClick={() => setToast(null)} aria-label="Dismiss" className="text-muted-foreground hover:text-foreground"><X className="size-4" /></button>
        </div>,
        document.body,
      )}
    </div>
  );
}
