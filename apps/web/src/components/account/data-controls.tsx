"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

/** Download my data / delete my account. */
export function DataControls({ username }: { username: string }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function del() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/me/delete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmUsername: typed }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "Couldn’t delete the account");
        return;
      }
      window.location.href = "/?deleted=1";
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-1">
        <Button asChild variant="outline"><a href="/api/me/export" download>Download my data</a></Button>
        <p className="text-xs text-muted-foreground">A JSON file with everything GoalFi stores about you: profile, challenges, evidence, trades, reputation, synced activity and notifications.</p>
      </div>
      {!open ? (
        <Button variant="ghost" className="text-no" onClick={() => setOpen(true)}>Delete my account…</Button>
      ) : (
        <div className="space-y-3 rounded-md border border-no/40 p-3">
          <p className="font-medium text-no">Delete your account</p>
          <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
            <li>Erased: your name, email, password, linked wallet and Telegram, connected apps and their synced data, your uploaded files and the text of your submissions, and your notifications.</li>
            <li>Kept without your name: trades and positions (they’re public on Solana anyway), reputation history, verification decisions and the audit log, because other people’s results depend on them.</li>
            <li>You’ll leave any challenge you’re still in. Challenges you run must be settled first.</li>
            <li>This can’t be undone. Winnings you haven’t claimed stay claimable from your wallet directly on-chain.</li>
          </ul>
          <label className="block space-y-1">
            <span>Type your username <b>{username}</b> to confirm</span>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} className="h-10 w-full rounded-md border bg-card px-3" autoComplete="off" />
          </label>
          <div className="flex gap-2">
            <Button variant="no" disabled={busy || typed.replace(/^@/, "").toLowerCase() !== username.toLowerCase()} onClick={del}>{busy ? "Deleting…" : "Delete my account forever"}</Button>
            <Button variant="outline" onClick={() => { setOpen(false); setTyped(""); setError(null); }}>Keep my account</Button>
          </div>
          {error && <p className="text-no" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
