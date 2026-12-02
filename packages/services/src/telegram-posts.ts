import { appMetric, metricSourceLabel } from "@goalfi/core";
import { b, card, esc, i, priceBar, timeLeft, when } from "./telegram-format";

/** Group announcements, as Telegram HTML. Buttons are URL buttons. */
export interface TelegramPost {
  text: string;
  buttons: { text: string; url: string }[];
  html: true;
}

interface ChallengeLike {
  title: string;
  slug: string;
  successCriteria: string;
  startDate: Date;
  endDate: Date;
  verificationMethod: string;
  appMetric: string | null;
}

function verifiedBy(c: ChallengeLike): string {
  const m = appMetric(c.appMetric);
  if (c.verificationMethod === "CONNECTED_APP" && m) return `⌚ Checked automatically from ${esc(metricSourceLabel(m))}`;
  if (c.verificationMethod === "HYBRID" && m) return `⌚ ${esc(metricSourceLabel(m))}, or 📸 proof checked by verifiers`;
  return "📸 Proof checked by verifiers";
}

export function newChallengePost(c: ChallengeLike, opts: { url: string; marketUrl?: string | null; yesPrice?: number | null; now?: Date }): TelegramPost {
  const now = opts.now ?? new Date();
  const started = c.startDate <= now;
  return {
    html: true,
    text: card(`🎯 ${b("New challenge")}`, [
      "",
      `<b>${esc(c.title)}</b>`,
      `🏁 ${esc(c.successCriteria)}`,
      "",
      started ? `⏳ Ends ${esc(when(c.endDate))} · ${timeLeft(c.endDate, now)}` : `🗓 Starts ${esc(when(c.startDate))} · ends ${esc(when(c.endDate))}`,
      verifiedBy(c),
      opts.marketUrl ? priceBar(opts.yesPrice) : null,
      "",
      i(opts.marketUrl ? "Join in, or predict whether the group makes it." : "Join in and hold each other to it."),
    ]),
    buttons: [{ text: "🙋 Join challenge", url: opts.url }, ...(opts.marketUrl ? [{ text: "📈 Predict", url: opts.marketUrl }] : [])],
  };
}

export function endedPost(c: { title: string }, url: string): TelegramPost {
  return {
    html: true,
    text: card(`⏱ ${b("Time’s up")}`, ["", `<b>${esc(c.title)}</b> has ended.`, "Trading is closed and submissions are being checked. The result follows once reviews and the dispute window are done."]),
    buttons: [{ text: "👀 Follow the result", url }],
  };
}

export function resolvedPost(c: { title: string }, outcome: "YES" | "NO", explanation: string, url: string, hasMarket: boolean): TelegramPost {
  return {
    html: true,
    text: card(`🏁 ${b("Result is in")}`, [
      "",
      `<b>${esc(c.title)}</b>`,
      outcome === "YES" ? "✅ <b>Goal achieved!</b> 🎉" : "❌ <b>Goal not achieved</b>",
      i(explanation),
      hasMarket ? "" : null,
      hasMarket ? `💰 ${outcome} holders can claim their winnings now.` : null,
    ]),
    buttons: [{ text: hasMarket ? "🏆 See results & claim" : "🏆 See results", url }],
  };
}

export function ideasPost(communityName: string, picks: { title: string; note: string; url: string }[], moreUrl: string): TelegramPost {
  return {
    html: true,
    text: card(`💡 ${b(`Challenge ideas for ${communityName}`)}`, [
      "",
      ...picks.map((p, n) => `${n + 1}. <b>${esc(p.title)}</b>\n    ${i(p.note)}`),
      "",
      "Admins can launch one with a tap. Each comes with its own prediction market.",
    ]),
    buttons: [...picks.map((_p, n) => ({ text: `▶ Launch idea ${n + 1}`, url: picks[n]!.url })), { text: "✨ More ideas", url: moreUrl }],
  };
}
