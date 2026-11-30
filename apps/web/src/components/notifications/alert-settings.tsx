"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { chime, disablePush, enablePush, pushState, setSoundOn, soundOn, type PushState } from "@/lib/push-client";

/** Turn phone/desktop alerts on for this device, the sound on or off, and send a test. */
export function AlertSettings({ telegramLinked }: { telegramLinked: boolean }) {
  const [state, setState] = useState<PushState | null>(null);
  const [sound, setSound] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    void pushState().then(setState);
    setSound(soundOn());
  }, []);

  async function act(fn: () => Promise<PushState>) {
    setBusy(true);
    setMsg(null);
    try {
      setState(await fn());
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message || "Something went wrong" });
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setBusy(true);
    setMsg(null);
    const res = await fetch("/api/notifications/test", { method: "POST" }).catch(() => null);
    setBusy(false);
    setMsg(res?.ok
      ? { ok: true, text: state === "on" ? "Sent. It should pop up on this device in a few seconds, and in the bell above." : "Sent. Watch the bell above (it checks every 20 seconds)." }
      : { ok: false, text: "Couldn’t send a test right now. Try again in a minute." });
  }

  return (
    <div className="space-y-4 text-sm">
      <div className="space-y-2">
        <div className="font-medium">Phone and desktop alerts</div>
        {state === null ? <p className="text-muted-foreground">Checking this device…</p>
          : state === "on" ? (
            <>
              <p className="text-yes">On for this device. You’ll get an alert even when GoalFi isn’t open.</p>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => act(disablePush)}>Turn off on this device</Button>
              </div>
            </>
          ) : state === "off" ? (
            <>
              <p className="text-muted-foreground">Get an alert on this phone or computer whenever you have a new notification, even when GoalFi isn’t open. Your browser will ask for permission.</p>
              <Button size="sm" disabled={busy} onClick={() => act(enablePush)}>{busy ? "Turning on…" : "Turn on alerts for this device"}</Button>
            </>
          ) : state === "denied" ? (
            <p className="text-warning">Notifications are blocked for GoalFi in this browser. Click the lock or settings icon next to the address bar, allow <b>Notifications</b>, then reload this page.</p>
          ) : state === "needs-home-screen" ? (
            <p className="text-muted-foreground">On iPhone and iPad, alerts work once GoalFi is on your Home Screen: tap the <b>Share</b> button in Safari, choose <b>Add to Home Screen</b>, open GoalFi from there, and come back to this page.</p>
          ) : (
            <p className="text-muted-foreground">This browser can’t show alerts. Try Chrome, Edge, Firefox or Safari.</p>
          )}
      </div>

      <label className="flex items-center gap-2">
        <input type="checkbox" checked={sound} onChange={(e) => { setSound(e.target.checked); setSoundOn(e.target.checked); if (e.target.checked) chime(); }} />
        Play a sound when a notification arrives while GoalFi is open
      </label>

      <div className="space-y-1">
        <Button size="sm" variant="outline" disabled={busy} onClick={test}>Send me a test notification</Button>
        {msg && <p className={msg.ok ? "text-yes" : "text-no"} role="status">{msg.text}</p>}
      </div>

      {!telegramLinked && <p className="text-xs text-muted-foreground">You can also get notifications in Telegram: link it in Settings.</p>}
    </div>
  );
}
