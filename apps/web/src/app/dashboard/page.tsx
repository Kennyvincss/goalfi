import Link from "next/link";
import { redirect } from "next/navigation";
import { CheckCircle2, Compass, Flame, Plus, Send, Star, Target } from "lucide-react";
import { prisma } from "@goalfi/db";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ChallengeCard } from "@/components/challenge-card";
import { EmptyState } from "@/components/empty-state";
import { KpiCard } from "@/components/kpi-card";
import { Badge } from "@/components/ui/badge";
import { formatProbability, displayStatus, successRate } from "@goalfi/core";
import { getCurrentUser } from "@/lib/server/auth";
import { challengeCardInclude, listChallenges } from "@/lib/server/queries";
import { userStats } from "@/lib/server/user-stats";
import { timeRemaining } from "@/lib/utils";
import { earnedBadges, nextBadges } from "@goalfi/core";
import { onboardingState, trackRecord } from "@goalfi/services";
import { services } from "@/lib/server/services";
import { BadgeList } from "@/components/profile/badges";
import { FinishOnboarding } from "@/components/onboarding/finish-button";

export const metadata = { title: "Dashboard" };
export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const user = await getCurrentUser();
  if (!user) redirect("/login?next=/dashboard");
  const [stats, active, trendingMarkets, positions, claimable, activity] = await Promise.all([
    userStats(user.id),
    prisma.challenge.findMany({
      where: { participants: { some: { userId: user.id } }, status: { in: ["ACTIVE", "UPCOMING", "IN_REVIEW"] } },
      orderBy: { endDate: "asc" }, take: 6, include: challengeCardInclude,
    }),
    listChallenges({ viewerId: user.id, sort: "markets", take: 3, onlyWithMarkets: true }),
    prisma.position.count({ where: { userId: user.id, market: { status: { in: ["OPEN", "CLOSED"] } } } }),
    prisma.position.count({ where: { userId: user.id, market: { status: "RESOLVED" } } }),
    prisma.challenge.findMany({
      where: { community: { members: { some: { userId: user.id } } }, status: { notIn: ["DRAFT", "PENDING_MARKET"] } },
      orderBy: { createdAt: "desc" }, take: 5, select: { slug: true, title: true, createdAt: true, community: { select: { name: true } } },
    }),
  ]);
  const deadlines = active.filter((c) => c.endDate > new Date()).slice(0, 5);
  const [onboarding, record] = await Promise.all([onboardingState(services(), user.id), trackRecord(services(), user.id)]);
  const badges = earnedBadges(record);
  const upNext = nextBadges(record, 3);
  const rate = successRate(record);
  const checklist = [
    { done: onboarding.hasAccount, label: "Connect a watch or app", hint: "so challenges verify themselves", href: "/welcome?step=1" },
    { done: onboarding.hasActivity, label: "Join or create a challenge", hint: "pick from ideas built for you", href: "/welcome?step=2" },
    { done: onboarding.telegram, label: "Connect Telegram", hint: "optional: reminders and group challenges", href: "/settings#telegram" },
    { done: onboarding.wallet, label: "Link a wallet", hint: "optional: only needed to trade", href: "/settings#wallet" },
  ];

  return (
    <div className="mx-auto max-w-7xl space-y-8 px-4 py-8 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Overview</h1>
          <p className="mt-1 text-sm text-muted-foreground">Welcome back, {user.displayName ?? user.username}. Here’s where your commitments stand.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {!user.telegramId && <Button asChild variant="outline"><Link href="/settings#telegram"><Send />Connect Telegram</Link></Button>}
          <Button asChild variant="outline"><Link href="/discover"><Compass />Explore</Link></Button>
          <Button asChild><Link href="/challenges/new"><Plus />Create challenge</Link></Button>
        </div>
      </div>

      {!onboarding.done && (
        <Card className="border-primary/40">
          <CardHeader className="flex-row items-center justify-between gap-2">
            <CardTitle>Getting started · {checklist.filter((c) => c.done).length}/{checklist.length}</CardTitle>
            <FinishOnboarding label="Dismiss" variant="ghost" size="sm" />
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 sm:grid-cols-2">
              {checklist.map((c) => (
                <li key={c.label}>
                  <Link href={c.href} className="flex items-start gap-2 rounded-md border p-3 text-sm hover:border-primary">
                    <span className={c.done ? "text-yes" : "text-muted-foreground"} aria-label={c.done ? "done" : "to do"}>{c.done ? "✓" : "○"}</span>
                    <span><span className={c.done ? "line-through opacity-70" : "font-medium"}>{c.label}</span><span className="block text-xs text-muted-foreground">{c.hint}</span></span>
                  </Link>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4" aria-label="Your numbers">
        <KpiCard icon={Star} tone="violet" label="Reputation" note={`${stats.approved} approved submission${stats.approved === 1 ? "" : "s"}`} value={stats.reputation} href={`/profile/${user.username}`} />
        <KpiCard icon={Target} tone="sky" label="Active challenges" note={`${stats.joined} joined · ${stats.created} created`} value={stats.active} href="/challenges" />
        <KpiCard icon={CheckCircle2} tone="emerald" label="Completed" note="challenges you finished" value={stats.completed}
          pill={rate !== null ? `${Math.round(rate * 100)}% success` : undefined} pillTone={rate !== null && rate >= 0.5 ? "up" : "down"} href={`/profile/${user.username}`} />
        <KpiCard icon={Flame} tone="amber" label="Current streak" note={`Best ${stats.longestStreak}`} value={stats.currentStreak}
          pill={user.walletAddress ? `${positions} open position${positions === 1 ? "" : "s"}` : undefined} pillTone="neutral" href={user.walletAddress ? "/portfolio" : "/challenges"} />
      </section>

      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Card className="min-w-0 overflow-hidden">
          <div className="flex items-center justify-between gap-3 p-5 pb-3">
            <div>
              <h2 className="font-semibold">Active challenges</h2>
              <p className="text-xs text-muted-foreground">What you’re part of right now</p>
            </div>
            <Button asChild variant="outline" size="sm"><Link href="/challenges">See all</Link></Button>
          </div>
          {active.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-y bg-muted/50 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <th className="px-5 py-2.5">Challenge</th><th className="px-3 py-2.5">Joined</th><th className="px-3 py-2.5">Ends</th><th className="px-3 py-2.5">Market</th><th className="px-5 py-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {active.map((c) => {
                    const yes = c.market?.snapshots[0]?.yesPrice;
                    const st = displayStatus(c.status, c.startDate);
                    return (
                      <tr key={c.id} className="hover:bg-muted/40">
                        <td className="px-5 py-3">
                          <Link href={`/challenges/${c.slug}`} className="line-clamp-1 font-medium hover:text-primary">{c.title}</Link>
                          <div className="text-xs text-muted-foreground">{c.category.name}{c.community ? ` · ${c.community.name}` : ""}</div>
                        </td>
                        <td className="px-3 py-3 tabular">{c._count.participants}</td>
                        <td className="whitespace-nowrap px-3 py-3 text-muted-foreground tabular">{timeRemaining(c.endDate)}</td>
                        <td className="px-3 py-3">{c.market && yes !== undefined && Number.isFinite(yes)
                          ? <span className="rounded-full bg-yes-soft px-2 py-0.5 text-xs font-semibold text-yes tabular">YES {formatProbability(yes)}</span>
                          : <span className="text-xs text-muted-foreground">{c.market ? "Opening" : "—"}</span>}</td>
                        <td className="px-5 py-3 text-right"><Badge variant={st === "ACTIVE" ? "yes" : st === "IN_REVIEW" ? "warning" : "outline"}>{st === "ACTIVE" ? "Live" : st === "IN_REVIEW" ? "In review" : "Upcoming"}</Badge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="p-5 pt-0"><EmptyState title="No active challenges" action={<Button asChild variant="outline"><Link href="/discover">Find one to join</Link></Button>} /></div>
          )}
        </Card>
        <div className="space-y-6">
          <Card>
            <CardHeader><CardTitle>Badges</CardTitle></CardHeader>
            <CardContent className="space-y-4 text-sm">
              {badges.length > 0 ? <BadgeList badges={badges} /> : <p className="text-muted-foreground">No badges yet. Finish a challenge to earn your first.</p>}
              {upNext.length > 0 && (
                <div className="space-y-2">
                  <p className="font-medium">Up next</p>
                  {upNext.map((n) => (
                    <div key={n.badge.id}>
                      <div className="flex justify-between text-xs"><span>{n.badge.emoji} {n.badge.label}: {n.badge.description.toLowerCase()}</span><span className="tabular">{Math.min(n.have, n.target)}/{n.target}</span></div>
                      <div className="mt-1 h-1.5 rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${Math.min(100, (n.have / n.target) * 100)}%` }} /></div>
                    </div>
                  ))}
                </div>
              )}
              <Link href={`/profile/${user.username}`} className="text-xs text-primary underline-offset-4 hover:underline">Your public profile →</Link>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Upcoming deadlines</CardTitle></CardHeader>
            <CardContent>
              {deadlines.length > 0 ? (
                <ul className="space-y-3 text-sm">
                  {deadlines.map((c) => (
                    <li key={c.id} className="flex justify-between gap-3">
                      <Link href={`/challenges/${c.slug}`} className="line-clamp-1 hover:text-primary">{c.title}</Link>
                      <span className="shrink-0 text-muted-foreground tabular">{timeRemaining(c.endDate)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-muted-foreground">Nothing due.</p>}
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Community activity</CardTitle></CardHeader>
            <CardContent>
              {activity.length > 0 ? (
                <ul className="space-y-3 text-sm">
                  {activity.map((a) => (
                    <li key={a.slug}>
                      <Link href={`/challenges/${a.slug}`} className="hover:text-primary">{a.title}</Link>
                      <div className="text-xs text-muted-foreground">New in {a.community?.name}</div>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-muted-foreground">Join a community to see its activity.</p>}
            </CardContent>
          </Card>
        </div>
      </div>

      <section>
        <h2 className="text-lg font-semibold">Trending markets</h2>
        <div className="mt-4">
          {trendingMarkets.length > 0 ? (
            <div className="grid gap-4 sm:grid-cols-3">{trendingMarkets.map((c) => <ChallengeCard key={c.id} c={c} linkTo="market" />)}</div>
          ) : <EmptyState title="No live markets yet" />}
        </div>
      </section>
    </div>
  );
}
