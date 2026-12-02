"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input, Label, Textarea } from "@/components/ui/input";
import { MAX_UPLOAD_BYTES, mb, shrinkImage } from "@/lib/shrink-image";

export function EvidenceForm({ challengeId, unit, needsDate, replaceable }: {
  challengeId: string;
  unit: string | null;
  needsDate: boolean;
  replaceable: { id: string; label: string }[];
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setMsg({ ok: true, text: "Preparing your files…" });
    try {
      const body = new FormData(e.currentTarget);
      const picked = body.getAll("files").filter((f): f is File => typeof f !== "string" && f.size > 0);
      const files = await Promise.all(picked.map(shrinkImage));
      const total = files.reduce((n, f) => n + f.size, 0);
      if (total > MAX_UPLOAD_BYTES) {
        const big = files.filter((f) => !f.type.startsWith("image/") || f.size > MAX_UPLOAD_BYTES / 2).map((f) => `${f.name} (${mb(f.size)})`);
        return setMsg({
          ok: false,
          text: `Your files add up to ${mb(total)}, and uploads can be at most ${mb(MAX_UPLOAD_BYTES)}. ${big.length ? `Too big: ${big.join(", ")}. ` : ""}Use a photo or screenshot instead of a video, or a shorter clip, or add a link to it instead.`,
        });
      }
      body.delete("files");
      for (const f of files) body.append("files", f, f.name);
      setMsg({ ok: true, text: "Uploading…" });
      const res = await fetch(`/api/challenges/${challengeId}/evidence`, { method: "POST", body });
      const data = (await res.json().catch(() => null)) as { error?: string; details?: unknown; contentHash?: string } | null;
      if (!res.ok) {
        const text = res.status === 413
          ? "The upload was too big for the server. Use a smaller photo or a screenshot, or add a link instead."
          : data?.error
            ? data.error + (data.details && typeof data.details === "object" ? `: ${Object.values(data.details as Record<string, string[]>).flat().join("; ")}` : "")
            : `The upload didn’t go through (error ${res.status}). Please try again.`;
        return setMsg({ ok: false, text });
      }
      form.current?.reset();
      setMsg({ ok: true, text: `Submitted and locked (hash ${String(data?.contentHash).slice(0, 12)}…). Verifiers have been notified.` });
      router.refresh();
    } catch {
      setMsg({ ok: false, text: "The upload didn’t go through: check your internet connection and try again." });
    } finally {
      setBusy(false);
    }
  }
  const today = new Date().toISOString().slice(0, 10);
  return (
    <form ref={form} onSubmit={onSubmit} className="space-y-3">
      <div className="space-y-1.5"><Label htmlFor="ev-desc">What did you do?</Label><Textarea id="ev-desc" name="description" required minLength={3} className="min-h-20" /></div>
      <div className="grid gap-3 sm:grid-cols-2">
        {unit && <div className="space-y-1.5"><Label htmlFor="ev-prog">Progress ({unit})</Label><Input id="ev-prog" name="progressValue" type="number" step="any" min={0} required /></div>}
        {needsDate && <div className="space-y-1.5"><Label htmlFor="ev-date">Day</Label><Input id="ev-date" name="activityDate" type="date" max={today} defaultValue={today} required /></div>}
      </div>
      <div className="space-y-1.5"><Label htmlFor="ev-files">Files (photos, screenshots, short video or PDF)</Label><Input id="ev-files" name="files" type="file" multiple accept="image/*,video/mp4,video/quicktime,video/webm,application/pdf,text/plain" className="py-1.5" />
        <p className="text-xs text-muted-foreground">Photos are shrunk automatically. Everything together must be under {mb(MAX_UPLOAD_BYTES)}; for a long video, add a link instead.</p></div>
      <div className="space-y-1.5"><Label htmlFor="ev-links">Links (one per line)</Label><Textarea id="ev-links" name="links" className="min-h-14" placeholder="https://www.strava.com/activities/…" /></div>
      {replaceable.length > 0 && (
        <div className="space-y-1.5"><Label htmlFor="ev-sup">Replaces an earlier submission? <span className="text-muted-foreground">(optional)</span></Label>
          <select id="ev-sup" name="supersedesId" className="h-10 w-full rounded-md border bg-card px-3 text-sm"><option value="">No, this is new</option>{replaceable.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
        </div>
      )}
      <p className="text-xs text-muted-foreground">Submissions can’t be edited after sending. To correct one, submit a replacement; the original stays visible in history.</p>
      {msg && <p className={msg.ok ? "text-sm text-yes" : "text-sm text-no"} role="status">{msg.text}</p>}
      <Button disabled={busy}>{busy ? "Uploading…" : "Submit evidence"}</Button>
    </form>
  );
}
