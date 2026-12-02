// Library entry: everything needed to run the bot either as a standalone process (src/index.ts)
// or inside the website as a Telegram webhook (apps/web /api/telegram/webhook).
export { createBot } from "./bot";
export { deliverNotifications, deliverOutbox } from "./dispatch";

export const BOT_COMMANDS = [
  { command: "menu", description: "🎯 Open the menu" },
  { command: "dashboard", description: "📊 Your stats and challenges" },
  { command: "challenges", description: "🎯 What’s running" },
  { command: "markets", description: "📈 Live predictions" },
  { command: "leaderboard", description: "🏆 Top members" },
  { command: "submit", description: "📤 Upload proof" },
  { command: "ideas", description: "💡 Challenge ideas" },
  { command: "join", description: "🙋 Join this group’s community" },
  { command: "help", description: "❓ How it works" },
];

export const ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"] as const;

/** Shown in an empty chat ("What can this bot do?") and on the bot's profile. */
export const BOT_DESCRIPTION = [
  "🎯 GoalFi turns real-life goals into challenges your friends can join.",
  "",
  "📸 Prove your progress, or let your watch count it",
  "✅ Get verified by people you trust",
  "📈 Predict who makes it",
  "🔔 Reminders, reviews and results, right here",
  "",
  "Tap Start to begin.",
].join("\n");
export const BOT_SHORT_DESCRIPTION = "Turn real-life goals into challenges and prediction markets. Prove it, get verified, predict who makes it. 🎯";

/** Set the bot's command list and profile texts (idempotent; safe to run on every start). */
export async function configureBotProfile(api: import("grammy").Api) {
  await api.setMyCommands(BOT_COMMANDS);
  await api.setMyDescription(BOT_DESCRIPTION).catch((e) => console.error("[bot] description:", (e as Error).message));
  await api.setMyShortDescription(BOT_SHORT_DESCRIPTION).catch((e) => console.error("[bot] short description:", (e as Error).message));
}
