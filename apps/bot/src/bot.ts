import { Bot, InlineKeyboard, type Context } from "grammy";
import type { UserFromGetMe } from "grammy/types";
import { prisma } from "@goalfi/db";
import {
  accountsConfigFromEnv,
  availableMetrics,
  isoWeek,
  weeklyPicks,
  joinCommunityByTelegram,
  linkTelegramAccount,
  linkTelegramGroup,
  migrateTelegramChat,
  reviewEvidence,
  ServiceError,
  unlinkTelegramGroup,
  type Actor,
  type ServiceContext,
} from "@goalfi/services";
import { b, card, esc, i, ideasPost } from "@goalfi/services";
import { deliverOutbox } from "./dispatch";
import { challengesView, dashboardView, helpView, leaderboardView, marketsView, menuView, notConnected, type Scope, type View } from "./views";

const isGroup = (ctx: Context) => ctx.chat?.type === "group" || ctx.chat?.type === "supergroup";

async function userByTelegram(tgId: number | undefined): Promise<Actor | null> {
  if (!tgId) return null;
  const u = await prisma.user.findUnique({ where: { telegramId: BigInt(tgId) } });
  if (!u || u.suspendedAt) return null;
  return { id: u.id, username: u.username, role: u.role, walletAddress: u.walletAddress };
}

function errText(e: unknown): string {
  if (e instanceof ServiceError) return e.message;
  console.error("[bot]", e);
  return "Something went wrong. Please try again later.";
}

export function createBot(token: string, svc: ServiceContext, opts: { botInfo?: UserFromGetMe; apiRoot?: string } = {}) {
  // apiRoot: optional self-hosted Telegram Bot API server (https://core.telegram.org/bots/api#using-a-local-bot-api-server).
  const bot = new Bot(token, { ...(opts.botInfo ? { botInfo: opts.botInfo } : {}), ...(opts.apiRoot ? { client: { apiRoot: opts.apiRoot } } : {}) });
  const url = (path: string) => new URL(path, svc.appUrl).toString();
  const linkHint = () => new InlineKeyboard().url("🔗 Link Telegram on GoalFi", url("/settings#telegram"));

  // ── /start (private: account link / welcome; group: group link) ──
  bot.command("start", async (ctx) => {
    const payload = ctx.match?.trim();
    if (isGroup(ctx)) {
      if (!payload) return void (await show(ctx, await menuFor(ctx)));
      try {
        const chatId = ctx.chat.id;
        const community = await linkTelegramGroup(svc, {
          code: payload,
          chatId,
          chatTitle: ("title" in ctx.chat ? ctx.chat.title : undefined) ?? "Telegram group",
          fromTelegramId: ctx.from!.id,
          isChatAdmin: async (uid) => ["creator", "administrator"].includes((await ctx.api.getChatMember(chatId, uid)).status),
          botIsMember: async () => ["member", "administrator"].includes((await ctx.api.getChatMember(chatId, ctx.me.id)).status),
        });
        await ctx.reply(card(`🎉 ${b("This group is now connected")}`, [
          "",
          `It’s linked to the GoalFi community ${b(community.name)}.`,
          "",
          "🎯 New challenges, ⏱ reminders and 🏁 results will be posted here.",
          `🙋 Members: type /join to join the community.`,
        ]), {
          parse_mode: "HTML",
          reply_markup: new InlineKeyboard().url("🌐 Open community", url(`/communities/${community.slug}`)).row().text("🎯 Challenges", "m:ch").text("💡 Ideas", "m:id"),
        });
        // Post this community's current challenges right away (queued by linkTelegramGroup).
        await deliverOutbox(ctx.api, svc).catch((e) => console.error("[bot] outbox after link failed", e));
      } catch (e) {
        await ctx.reply(`⚠️ ${esc(errText(e))}`, { parse_mode: "HTML", reply_markup: linkHint() });
      }
      return;
    }
    if (payload) {
      try {
        const user = await linkTelegramAccount(svc, payload, { id: ctx.from!.id, username: ctx.from!.username });
        const v = await menuView(url, { kind: "private", userId: user.id }, user.username);
        await ctx.reply(card(`✅ ${b(`Linked to GoalFi account @${user.username}`)}`, ["", "You’ll get reminders, review requests and results right here.", "", i("Here’s your menu:")]), { parse_mode: "HTML", reply_markup: v.keyboard });
      } catch (e) {
        await ctx.reply(`⚠️ ${esc(errText(e))}`, { parse_mode: "HTML" });
      }
      return;
    }
    await show(ctx, await menuFor(ctx));
  });

  bot.command(["menu", "help"], async (ctx) => show(ctx, ctx.message?.text?.startsWith("/help") ? helpView() : await menuFor(ctx)));

  bot.command("join", async (ctx) => {
    if (!isGroup(ctx)) return void (await ctx.reply("Use /join inside a connected group."));
    const m = await joinCommunityByTelegram(svc, ctx.chat.id, ctx.from!.id);
    await ctx.reply(m ? `🙌 ${ctx.from?.first_name ? esc(ctx.from.first_name) + ", y" : "Y"}ou’re a member of this community on GoalFi.` : "🔗 Link your Telegram account to GoalFi first, or ask an admin to connect this group.", { parse_mode: "HTML", reply_markup: m ? new InlineKeyboard().text("🎯 See challenges", "m:ch") : linkHint() });
  });

  async function communityOf(ctx: Context) {
    if (!isGroup(ctx)) return null;
    return prisma.community.findUnique({ where: { telegramChatId: BigInt(ctx.chat!.id) } });
  }

  async function scopeOf(ctx: Context): Promise<Scope> {
    if (isGroup(ctx)) {
      const c = await communityOf(ctx);
      return { kind: "group", communityId: c?.id ?? null, communityName: c?.name ?? null };
    }
    return { kind: "private", userId: (await userByTelegram(ctx.from?.id))?.id ?? null };
  }

  async function menuFor(ctx: Context): Promise<View> {
    const scope = await scopeOf(ctx);
    const name = scope.kind === "private" && scope.userId ? (await userByTelegram(ctx.from?.id))?.username ?? null : null;
    return menuView(url, scope, name);
  }

  /** Send a view as a new message. */
  const show = (ctx: Context, v: View) => ctx.reply(v.text, { parse_mode: "HTML", reply_markup: v.keyboard, link_preview_options: { is_disabled: true } });

  bot.command("dashboard", async (ctx) => {
    const user = await userByTelegram(ctx.from?.id);
    if (!user) return void (await ctx.reply("🔗 Link your Telegram account to GoalFi first.", { reply_markup: linkHint() }));
    await show(ctx, await dashboardView(svc, url, user.id));
  });

  bot.command("challenges", async (ctx) => {
    const scope = await scopeOf(ctx);
    if (scope.kind === "group" && !scope.communityId) return void (await show(ctx, notConnected(url)));
    if (scope.kind === "private" && !scope.userId) return void (await ctx.reply("🔗 Link your Telegram account to see your challenges.", { reply_markup: linkHint() }));
    await show(ctx, await challengesView(svc, url, scope));
  });

  bot.command("markets", async (ctx) => show(ctx, await marketsView(svc, url, await scopeOf(ctx))));
  bot.command("leaderboard", async (ctx) => show(ctx, await leaderboardView(url, await scopeOf(ctx))));

  // ── Menu buttons: switch the message in place ──
  bot.callbackQuery(/^m:(menu|dash|ch|mk|lb|id|help)$/, async (ctx) => {
    const scope = await scopeOf(ctx);
    const which = ctx.match[1];
    let v: View;
    if (which === "dash") v = await dashboardView(svc, url, scope.kind === "private" ? scope.userId : (await userByTelegram(ctx.from.id))?.id ?? null);
    else if (which === "ch") v = await challengesView(svc, url, scope);
    else if (which === "mk") v = await marketsView(svc, url, scope);
    else if (which === "lb") v = await leaderboardView(url, scope);
    else if (which === "help") v = helpView();
    else if (which === "id") v = await ideasView(ctx, scope);
    else v = await menuFor(ctx);
    await ctx.answerCallbackQuery();
    await ctx.editMessageText(v.text, { parse_mode: "HTML", reply_markup: v.keyboard, link_preview_options: { is_disabled: true } })
      .catch(async (e) => {
        // "message is not modified" (same screen tapped twice) is fine; anything else: send it fresh.
        if (!/not modified/i.test(String((e as Error).message))) await show(ctx, v);
      });
  });

  async function ideasView(ctx: Context, scope: Scope): Promise<View> {
    if (scope.kind !== "group") return { text: card(`💡 ${b("Challenge ideas")}`, ["", "Ideas built from your own data, and ideas anyone can do."]), keyboard: new InlineKeyboard().url("✨ Browse ideas", url("/ideas")).row().text("◀ Menu", "m:menu") };
    if (!scope.communityId) return notConnected(url);
    const community = await prisma.community.findUniqueOrThrow({ where: { id: scope.communityId } });
    const members = await prisma.communityMember.count({ where: { communityId: community.id } });
    const cfg = accountsConfigFromEnv(svc.appUrl, process.env);
    const telegramMembers = await ctx.getChatMemberCount().catch(() => null);
    const picks = weeklyPicks(svc, { id: community.id, name: community.name, memberCount: members, telegramMembers }, availableMetrics(cfg), isoWeek(svc.now()));
    const post = ideasPost(community.name, picks, url("/ideas?tab=groups"));
    const kb = new InlineKeyboard();
    post.buttons.forEach((x) => kb.url(x.text, x.url).row());
    return { text: post.text, keyboard: kb.text("◀ Menu", "m:menu") };
  }

  bot.command("ideas", async (ctx) => {
    if (!isGroup(ctx)) return void (await show(ctx, await ideasView(ctx, await scopeOf(ctx))));
    const community = await communityOf(ctx);
    if (!community) return void (await show(ctx, notConnected(url)));
    const arg = (ctx.match ?? "").toString().trim().toLowerCase();
    if (arg === "on" || arg === "off") {
      const member = ctx.from ? await ctx.getChatMember(ctx.from.id).catch(() => null) : null;
      if (!member || !["creator", "administrator"].includes(member.status)) return void (await ctx.reply("Only group admins can change this."));
      await prisma.community.update({ where: { id: community.id }, data: { weeklyIdeas: arg === "on" } });
      return void (await ctx.reply(arg === "on" ? "💡 Weekly challenge ideas are on. They’re posted on Mondays." : "💤 Weekly challenge ideas are off. Use /ideas any time."));
    }
    await show(ctx, await ideasView(ctx, await scopeOf(ctx)));
  });

  bot.command("leaderboard", async (ctx) => {
    const community = await communityOf(ctx);
    const top = await prisma.user.findMany({
      where: { reputationScore: { gt: 0 }, suspendedAt: null, ...(community ? { memberships: { some: { communityId: community.id } } } : {}) },
      orderBy: { reputationScore: "desc" }, take: 10, select: { username: true, reputationScore: true },
    });
    if (!top.length) return void (await ctx.reply("No rankings yet. Complete challenges to earn reputation!"));
    await ctx.reply([`🏆 <b>${community ? esc(community.name) : "Global"} leaderboard</b>`, ...top.map((u, i) => `${i + 1}. @${esc(u.username)}: ${u.reputationScore} pts`)].join("\n"), { parse_mode: "HTML" });
  });

  bot.command("submit", async (ctx) => {
    const user = await userByTelegram(ctx.from?.id);
    if (!user) return void (await ctx.reply("Link your Telegram account to GoalFi first.", { reply_markup: linkHint() }));
    const list = await prisma.challenge.findMany({ where: { participants: { some: { userId: user.id, status: "JOINED" } }, status: { in: ["ACTIVE", "IN_REVIEW"] } }, take: 8, orderBy: { endDate: "asc" } });
    if (!list.length) return void (await ctx.reply("📭 You have no challenges accepting proof right now.", { reply_markup: new InlineKeyboard().text("🎯 Find challenges", "m:ch") }));
    const kb = new InlineKeyboard();
    for (const c of list) kb.url(`📤 ${c.title.slice(0, 40)}`, url(`/challenges/${c.slug}`)).row();
    await ctx.reply(card(`📤 ${b("Upload proof")}`, ["", "Proof is uploaded on GoalFi, where files are locked so they can’t be changed later.", "", i("Pick a challenge:")]), { parse_mode: "HTML", reply_markup: kb });
  });

  // ── Quick review action from a verifier's notification ──
  bot.callbackQuery(/^rv:a:([a-z0-9]{20,40})$/, async (ctx) => {
    const user = await userByTelegram(ctx.from.id);
    if (!user) return void (await ctx.answerCallbackQuery({ text: "Link your Telegram account to GoalFi first.", show_alert: true }));
    try {
      const r = await reviewEvidence(svc, user, ctx.match[1]!, { decision: "APPROVE" });
      await ctx.answerCallbackQuery({ text: r.status === "APPROVED" ? "Approved: threshold reached ✅" : `Approval recorded (${r.approvals} so far)` });
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => undefined);
      await ctx.reply(r.status === "APPROVED" ? "✅ Approved. It now counts toward the result." : `👍 Your approval is in (${r.approvals} so far). It counts once enough verifiers agree.`).catch(() => undefined);
    } catch (e) {
      await ctx.answerCallbackQuery({ text: errText(e), show_alert: true });
    }
  });

  // ── Membership changes ──
  bot.on("my_chat_member", async (ctx) => {
    const status = ctx.myChatMember.new_chat_member.status;
    if (status === "left" || status === "kicked") await unlinkTelegramGroup(svc, ctx.chat.id);
  });
  bot.on("message:migrate_to_chat_id", async (ctx) => {
    await migrateTelegramChat(svc, ctx.chat.id, ctx.message.migrate_to_chat_id);
  });

  bot.catch((err) => console.error("[bot] update failed:", err.error));
  return bot;
}
