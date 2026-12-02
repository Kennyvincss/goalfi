import { InlineKeyboard } from "grammy";
import { prisma } from "@goalfi/db";
import { earnedBadges, successRate } from "@goalfi/core";
import { a, b, card, DIVIDER, esc, i, priceBar, rank, timeLeft, trackRecord, type ServiceContext } from "@goalfi/services";

/** A screen the bot can send as a new message or switch to in place (menu buttons). */
export interface View {
  text: string;
  keyboard: InlineKeyboard;
}

export type Scope = { kind: "private"; userId: string | null } | { kind: "group"; communityId: string | null; communityName: string | null };

const ACTIVE = ["ACTIVE", "UPCOMING", "IN_REVIEW"] as const;

export function menuKeyboard(url: (p: string) => string, scope: Scope): InlineKeyboard {
  const kb = new InlineKeyboard();
  if (scope.kind === "private") kb.text("📊 My dashboard", "m:dash").text("🎯 Challenges", "m:ch").row();
  else kb.text("🎯 Challenges", "m:ch").text("🏆 Leaderboard", "m:lb").row();
  kb.text("📈 Markets", "m:mk");
  if (scope.kind === "private") kb.text("🏆 Leaderboard", "m:lb");
  else kb.text("💡 Ideas", "m:id");
  kb.row().text("❓ How it works", "m:help").url("🌐 Open GoalFi", url("/dashboard"));
  return kb;
}

const back = (kb: InlineKeyboard) => kb.row().text("◀ Menu", "m:menu");

export async function menuView(url: (p: string) => string, scope: Scope, name: string | null): Promise<View> {
  const text = scope.kind === "group"
    ? card(`🎯 ${b("GoalFi")}${scope.communityName ? ` · ${esc(scope.communityName)}` : ""}`, [
      "",
      "Real goals, real accountability. Set a challenge, prove your progress, and let the group predict who makes it.",
      "",
      i("Pick something below."),
    ])
    : card(`👋 ${b(name ? `Hey @${name}!` : "Welcome to GoalFi!")}`, [
      "",
      "Turn your goals into challenges your friends can join, prove your progress, and predict the outcomes.",
      "",
      name ? "🔔 You’ll get reminders, review requests and results right here." : "🔗 Link your account to get reminders, review requests and results here.",
      "",
      i("Pick something below."),
    ]);
  const kb = menuKeyboard(url, scope);
  if (scope.kind === "private" && !name) kb.row().url("🔗 Link my GoalFi account", url("/settings#telegram"));
  return { text, keyboard: kb };
}

export function helpView(): View {
  return {
    text: card(`❓ ${b("How GoalFi works")}`, [
      "",
      `1️⃣ ${b("Create a challenge")} — a goal with clear rules, like “run 50 km this month”.`,
      `2️⃣ ${b("Join & prove it")} — upload proof, or connect a watch and it counts on its own.`,
      `3️⃣ ${b("Get verified")} — trusted verifiers approve, with a window to dispute.`,
      `4️⃣ ${b("Predict")} — anyone can trade YES/NO on whether the goal is reached.`,
      "",
      DIVIDER,
      `${b("Commands")}`,
      "/menu — this menu",
      "/dashboard — your stats",
      "/challenges — what’s running",
      "/markets — live predictions",
      "/leaderboard — top members",
      "/submit — upload proof",
      "/ideas — ideas for this group",
      "/join — join this group’s community",
    ]),
    keyboard: back(new InlineKeyboard()),
  };
}

export async function dashboardView(svc: ServiceContext, url: (p: string) => string, userId: string | null): Promise<View> {
  if (!userId) return { text: card(`📊 ${b("Your dashboard")}`, ["", "Link your GoalFi account first, then your stats show up here."]), keyboard: back(new InlineKeyboard().url("🔗 Link account", url("/settings#telegram"))) };
  const [u, active, rec, streak] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { username: true, reputationScore: true } }),
    prisma.challenge.findMany({ where: { participants: { some: { userId, status: "JOINED" } }, status: { in: [...ACTIVE] } }, orderBy: { endDate: "asc" }, take: 5 }),
    trackRecord(svc, userId),
    prisma.streak.findFirst({ where: { userId }, orderBy: { current: "desc" }, select: { current: true } }),
  ]);
  const rate = successRate(rec);
  const badges = earnedBadges(rec);
  const now = svc.now();
  return {
    text: card(`📊 ${b(`@${u.username}`)}`, [
      "",
      `⭐ ${b(String(u.reputationScore))} reputation   🔥 ${b(String(streak?.current ?? 0))} streak`,
      `🎯 ${rec.joined} joined · ✅ ${rec.completed} completed${rate !== null ? ` · ${Math.round(rate * 100)}% success` : ""}`,
      badges.length ? `🏅 ${badges.slice(-4).map((x) => `${x.emoji} ${esc(x.label)}`).join("  ")}` : null,
      "",
      DIVIDER,
      active.length ? b("In progress") : i("Nothing in progress. Find something to join!"),
      ...active.map((c) => `• ${a(url(`/challenges/${c.slug}`), c.title)}\n   ⏳ ${c.status === "IN_REVIEW" ? "being reviewed" : c.startDate > now ? `starts ${timeLeft(c.startDate, now).replace(" left", "")}` : timeLeft(c.endDate, now)}`),
    ]),
    keyboard: back(new InlineKeyboard().url("🌐 Open dashboard", url("/dashboard")).url("📤 Upload proof", url("/challenges"))),
  };
}

export async function challengesView(svc: ServiceContext, url: (p: string) => string, scope: Scope): Promise<View> {
  if (scope.kind === "private" && !scope.userId) return { text: card(`🎯 ${b("Challenges")}`, ["", "Link your GoalFi account to see your challenges."]), keyboard: back(new InlineKeyboard().url("🔗 Link account", url("/settings#telegram"))) };
  if (scope.kind === "group" && !scope.communityId) return notConnected(url);
  const list = await prisma.challenge.findMany({
    where: scope.kind === "group"
      ? { communityId: scope.communityId!, status: { in: [...ACTIVE] }, visibility: { not: "PRIVATE" } }
      : { participants: { some: { userId: scope.userId! } }, status: { in: [...ACTIVE] } },
    orderBy: { endDate: "asc" }, take: 6,
    include: { _count: { select: { participants: true } }, market: { select: { status: true, initialPriceBps: true, snapshots: { orderBy: { takenAt: "desc" }, take: 1, select: { yesPrice: true } } } } },
  });
  const now = svc.now();
  const title = scope.kind === "group" ? `🎯 ${b("Challenges in this group")}` : `🎯 ${b("Your challenges")}`;
  if (!list.length)
    return { text: card(title, ["", i("Nothing running right now."), "", "Start one in a minute on GoalFi."]), keyboard: back(new InlineKeyboard().url("➕ Create a challenge", url("/challenges/new")).url("💡 Ideas", url("/ideas"))) };
  const kb = new InlineKeyboard();
  list.slice(0, 4).forEach((c) => kb.url(`👉 ${c.title.slice(0, 38)}`, url(`/challenges/${c.slug}`)).row());
  return {
    text: card(title, [
      "",
      ...list.flatMap((c, n) => [
        `${n + 1}. ${a(url(`/challenges/${c.slug}`), c.title)}`,
        `    👥 ${c._count.participants} joined · ⏳ ${c.status === "IN_REVIEW" ? "being reviewed" : c.startDate > now ? `starts in ${timeLeft(c.startDate, now).replace(" left", "")}` : timeLeft(c.endDate, now)}`,
        c.market && c.market.status === "OPEN" ? `    ${priceBar(c.market.snapshots[0]?.yesPrice ?? c.market.initialPriceBps / 10_000)}` : null,
      ].filter((l): l is string => !!l)),
    ]),
    keyboard: back(kb.url("➕ New challenge", url("/challenges/new"))),
  };
}

export async function marketsView(svc: ServiceContext, url: (p: string) => string, scope: Scope): Promise<View> {
  const markets = await prisma.market.findMany({
    where: { status: "OPEN", challenge: { visibility: "PUBLIC", ...(scope.kind === "group" && scope.communityId ? { communityId: scope.communityId } : {}) } },
    orderBy: { liquidity: "desc" }, take: 6,
    include: { challenge: { select: { slug: true, title: true, marketQuestion: true, endDate: true } }, snapshots: { orderBy: { takenAt: "desc" }, take: 1 } },
  });
  if (!markets.length)
    return { text: card(`📈 ${b("Live markets")}`, ["", i("No live markets right now."), "", "Create a challenge with a market and it shows up here."]), keyboard: back(new InlineKeyboard().url("🌐 Browse markets", url("/markets"))) };
  const now = svc.now();
  return {
    text: card(`📈 ${b("Live markets")}`, [
      "",
      ...markets.flatMap((m) => [
        `${a(url(`/markets/${m.challenge.slug}`), m.challenge.marketQuestion ?? m.challenge.title)}`,
        `${priceBar(m.snapshots[0]?.yesPrice ?? m.initialPriceBps / 10_000)} · ⏳ ${timeLeft(m.challenge.endDate, now)}`,
        "",
      ]),
      i("Prices are the crowd’s odds that the goal is reached."),
    ]),
    keyboard: back(new InlineKeyboard().url("💹 Trade on GoalFi", url("/markets"))),
  };
}

export async function leaderboardView(url: (p: string) => string, scope: Scope): Promise<View> {
  const communityId = scope.kind === "group" ? scope.communityId : null;
  const top = await prisma.user.findMany({
    where: { reputationScore: { gt: 0 }, suspendedAt: null, ...(communityId ? { memberships: { some: { communityId } } } : {}) },
    orderBy: { reputationScore: "desc" }, take: 10, select: { username: true, reputationScore: true },
  });
  const name = scope.kind === "group" && scope.communityName ? scope.communityName : "GoalFi";
  if (!top.length) return { text: card(`🏆 ${b(`${name} leaderboard`)}`, ["", i("No rankings yet. Complete challenges to earn reputation!")]), keyboard: back(new InlineKeyboard()) };
  return {
    text: card(`🏆 ${b(`${name} leaderboard`)}`, ["", ...top.map((u, n) => `${rank(n)} @${esc(u.username)} — ${b(String(u.reputationScore))} pts`)]),
    keyboard: back(new InlineKeyboard().url("🌐 Full leaderboard", url("/leaderboard"))),
  };
}

export function notConnected(url: (p: string) => string): View {
  return {
    text: card(`🔌 ${b("This group isn’t connected yet")}`, ["", "A group admin can connect it from GoalFi in a few taps. Then new challenges, results and ideas are posted here."]),
    keyboard: new InlineKeyboard().url("🔗 Connect this group", url("/telegram")),
  };
}
