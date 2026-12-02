/**
 * Telegram message building blocks (HTML parse mode), shared by the bot and by group announcements.
 * Everything user-provided goes through `esc`.
 */

export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export const b = (s: string) => `<b>${esc(s)}</b>`;
export const i = (s: string) => `<i>${esc(s)}</i>`;
export const a = (href: string, text: string) => `<a href="${esc(href)}">${esc(text)}</a>`;

/** ▰▰▰▰▰▰▱▱▱▱ for a 0..1 value. */
export function bar(p: number, width = 10): string {
  const n = Math.max(0, Math.min(width, Math.round((Number.isFinite(p) ? p : 0) * width)));
  return "▰".repeat(n) + "▱".repeat(width - n);
}

export const pct = (p: number) => `${Math.round(p * 100)}%`;

/** "YES ▰▰▰▰▰▰▱▱▱▱ 62%", or a note when there's no price yet. */
export function priceBar(yes: number | null | undefined): string {
  if (yes === null || yes === undefined || !Number.isFinite(yes)) return "📈 Market opening soon";
  return `📈 YES <code>${bar(yes)}</code> ${pct(yes)}`;
}

/** "3d 4h left", "5h left", "ended". */
export function timeLeft(end: Date, now = new Date()): string {
  const ms = end.getTime() - now.getTime();
  if (ms <= 0) return "ended";
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return d > 0 ? `${d}d ${h}h left` : h > 0 ? `${h}h ${m}m left` : `${Math.max(1, m)}m left`;
}

/** "Fri 12 Dec, 18:00 UTC" */
export function when(d: Date): string {
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  return `${day}, ${t} UTC`;
}

export const MEDALS = ["🥇", "🥈", "🥉"];
export const rank = (index: number) => MEDALS[index] ?? `<b>${index + 1}.</b>`;

export const DIVIDER = "┈┈┈┈┈┈┈┈┈┈┈┈";

/** A message with a heading, optional subtitle and body lines (empty strings keep a blank line). */
export function card(heading: string, lines: (string | null | undefined | false)[]): string {
  return [heading, ...lines.filter((l): l is string => typeof l === "string")].join("\n");
}
