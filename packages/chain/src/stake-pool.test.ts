import { describe, expect, it } from "vitest";
import { stakePoolDurations } from "./authority";
import { launchBlocker, stakeMath } from "./stake-pool";

describe("stake pools", () => {
  it("says why a pool can't launch", () => {
    const min = 2_000_000n;
    expect(launchBlocker({ yesTotal: 5_000_000n, noTotal: 0n, minTotal: min })).toMatch(/one of the sides/);
    expect(launchBlocker({ yesTotal: 1_000_000n, noTotal: 500_000n, minTotal: min })).toMatch(/Not enough/);
    expect(launchBlocker({ yesTotal: 1_000_000_000n, noTotal: 1_000_000n, minTotal: min })).toMatch(/one-sided/);
    expect(launchBlocker({ yesTotal: 30_000_000n, noTotal: 10_000_000n, minTotal: min })).toBeNull();
  });

  it("prices odds and payouts from the stakes", () => {
    expect(stakeMath.yesOdds(30, 10)).toBeCloseTo(0.75);
    // A YES staker with 10 of the 30 YES gets a third of the 40 pot if YES wins.
    expect(stakeMath.payoutIfWins(30, 10, "YES", 10)).toBeCloseTo(40 / 3);
    expect(stakeMath.payoutIfWins(30, 10, "NO", 10)).toBeCloseTo(40);
    // Liquidity share is capped at the favourite's share, so the kept floor covers the winners' stakes.
    expect(stakeMath.effectiveLpBps(30, 10, 5000)).toBeLessThanOrEqual(7500);
    expect(stakeMath.kept(30, 10, 5000)).toBeGreaterThanOrEqual(10);
  });

  it("enforces the program's duration bounds", () => {
    const now = Date.UTC(2026, 0, 1);
    const at = (mins: number) => new Date(now + mins * 60_000);
    expect(stakePoolDurations({ commitEnd: at(60), marketEnd: at(24 * 60) }, now)).toEqual({ commitDurationSecs: 3600, marketDurationSecs: 23 * 3600 });
    expect(() => stakePoolDurations({ commitEnd: at(0.5), marketEnd: at(60) }, now)).toThrow(/1 minute and 7 days/);
    expect(() => stakePoolDurations({ commitEnd: at(60), marketEnd: at(62) }, now)).toThrow(/5 minutes and 30 days/);
  });
});
