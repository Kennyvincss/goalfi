"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useAction } from "@/app/challenges/[slug]/_panels/use-action";

/** Turn the emergency stop on (with a reason) or off. */
export function EmergencyControl({ paused, reason, since, by }: { paused: boolean; reason: string | null; since: string | null; by: string | null }) {
  const { run, busy, error } = useAction();
  const [why, setWhy] = useState("");
  const [sure, setSure] = useState(false);
  if (paused)
    return (
      <div className="space-y-3">
        <p className="rounded-md bg-no-soft px-3 py-2 text-sm text-no" role="alert">
          <b>Emergency stop is ON</b>{by && ` (turned on by @${by}${since ? ` at ${new Date(since).toLocaleString()}` : ""})`}: {reason}
        </p>
        <Button onClick={() => run("/api/admin/emergency", { json: { paused: false } })} disabled={busy}>{busy ? "Resuming…" : "Turn off and resume GoalFi"}</Button>
        {error && <p className="text-sm text-no" role="alert">{error}</p>}
      </div>
    );
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Pauses trading and funding on GoalFi’s screens, creating new markets, and settling markets (by hand and automatically), and shows a banner on every page.
        Claiming winnings from settled markets keeps working. Trades sent straight to the pm-AMM program can’t be stopped.
      </p>
      <input value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Why (shown to everyone), e.g. “Investigating a pricing problem”" maxLength={300}
        className="h-10 w-full rounded-md border bg-card px-3 text-sm" aria-label="Reason for the emergency stop" />
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I want to pause GoalFi now</label>
      <Button variant="no" disabled={busy || !sure || why.trim().length < 5} onClick={() => run("/api/admin/emergency", { json: { paused: true, reason: why } })}>
        {busy ? "Stopping…" : "Turn on emergency stop"}
      </Button>
      {error && <p className="text-sm text-no" role="alert">{error}</p>}
    </div>
  );
}

/** Approve / reject another admin's override; the requester can cancel their own. */
export function OverrideDecision({ id, own }: { id: string; own: boolean }) {
  const { run, busy, error } = useAction();
  const [note, setNote] = useState("");
  return (
    <div className="space-y-2">
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional, audited)" maxLength={1000} className="h-9 w-full rounded-md border bg-card px-3 text-sm" aria-label="Decision note" />
      <div className="flex flex-wrap gap-2">
        {own ? (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run(`/api/admin/overrides/${id}`, { json: { action: "reject", note } })}>Cancel my request</Button>
            <span className="self-center text-xs text-muted-foreground">Another platform admin has to approve it.</span>
          </>
        ) : (
          <>
            <Button size="sm" disabled={busy} onClick={() => run(`/api/admin/overrides/${id}`, { json: { action: "approve", note } })}>{busy ? "Working…" : "Approve and settle"}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run(`/api/admin/overrides/${id}`, { json: { action: "reject", note } })}>Reject</Button>
          </>
        )}
      </div>
      {error && <p className="text-sm text-no" role="alert">{error}</p>}
    </div>
  );
}
