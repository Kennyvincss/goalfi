"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { localHref, timeAgo } from "@/lib/push-client";

interface Item { id: string; message: string; link: string | null; read: boolean; createdAt: string }
interface Page { items: Item[]; unread: number; nextBefore: string | null }

/** Full notification history with "mark all read" and "load more". */
export function NotificationList({ initial }: { initial: Page }) {
  const router = useRouter();
  const [items, setItems] = useState(initial.items);
  const [unread, setUnread] = useState(initial.unread);
  const [next, setNext] = useState(initial.nextBefore);
  const [busy, setBusy] = useState(false);

  async function markAll() {
    const res = await fetch("/api/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ all: true }) });
    if (res.ok) {
      setUnread(0);
      setItems((xs) => xs.map((x) => ({ ...x, read: true })));
      router.refresh();
    }
  }
  async function more() {
    if (!next) return;
    setBusy(true);
    const res = await fetch(`/api/notifications?limit=30&before=${encodeURIComponent(next)}`, { cache: "no-store" });
    setBusy(false);
    if (!res.ok) return;
    const page = (await res.json()) as Page;
    setItems((xs) => [...xs, ...page.items]);
    setNext(page.nextBefore);
  }
  function opened(i: Item) {
    if (i.read) return;
    setItems((xs) => xs.map((x) => (x.id === i.id ? { ...x, read: true } : x)));
    setUnread((u) => Math.max(0, u - 1));
    void fetch("/api/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [i.id] }) });
  }

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between space-y-0">
        <CardTitle>{unread > 0 ? `${unread} unread` : "All caught up"}</CardTitle>
        {unread > 0 && <Button size="sm" variant="outline" onClick={markAll}>Mark all read</Button>}
      </CardHeader>
      <CardContent>
        {items.length === 0 ? <p className="text-sm text-muted-foreground">No notifications yet.</p> : (
          <ul className="divide-y">
            {items.map((i) => (
              <li key={i.id}>
                <Link href={localHref(i.link)} onClick={() => opened(i)} className="flex gap-3 py-3 text-sm hover:bg-muted/50">
                  <span className={`mt-1.5 size-2 shrink-0 rounded-full ${i.read ? "bg-transparent" : "bg-primary"}`} aria-label={i.read ? undefined : "unread"} />
                  <span className="min-w-0 flex-1">
                    <span className={`block break-words ${i.read ? "text-muted-foreground" : "font-medium"}`}>{i.message}</span>
                    <span className="text-xs text-muted-foreground">{timeAgo(i.createdAt)}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {next && <div className="pt-3"><Button size="sm" variant="ghost" disabled={busy} onClick={more}>{busy ? "Loading…" : "Load older"}</Button></div>}
      </CardContent>
    </Card>
  );
}
