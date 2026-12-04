"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { PublicKey, type Transaction } from "@solana/web3.js";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { buildClaimStakeTx, buildRefundStakeTx, buildStakeTx, PmAmmClient, preflightTransaction, stakeMath } from "@goalfi/chain/browser";
import { formatProbability } from "@goalfi/core";
import { NETWORK } from "@/lib/network";
import { friendlyError } from "@/app/markets/[slug]/live-market";
import { ProbabilityBar } from "@/components/challenge-card";
import { WalletButton } from "@/components/wallet/wallet-button";
import { Button } from "@/components/ui/button";
import { cn, timeRemaining } from "@/lib/utils";

/** What /api/challenges/[id]/stake-pool returns (services `StakePoolSummary`). */
export interface StakePoolData {
  status: string;
  pool: string;
  collateralMint: string;
  closesAt: string | null;
  marketEndsAt: string;
  yes: number;
  no: number;
  stakers: number;
  lpBps: number;
  launched: boolean;
  market: string | null;
  settled: boolean;
  voided: boolean;
  winningSide: "YES" | "NO" | null;
  payoutPool: number;
  mine: { yes: number; no: number } | null;
  blocked: { yes: string | null; no: string | null };
  error: string | null;
}

interface Props {
  challengeId: string;
  marketId: string;
  slug: string;
  programId: string;
  collateralSymbol: string;
  linkedWallet: string | null;
  signedIn: boolean;
  pausedReason: string | null;
  /** Server-rendered totals from GoalFi's cache; replaced by live chain data on load. */
  initial: StakePoolData;
}

const n = (v: number) => v.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Stake YES/NO into the pot while staking is open; afterwards, follow the market and collect or take the stake back. */
export function StakePoolPanel(p: Props) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [d, setD] = useState<StakePoolData>(p.initial);
  const [side, setSide] = useState<"YES" | "NO">("YES");
  const [amount, setAmount] = useState(5);
  const [stage, setStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const client = useMemo(() => PmAmmClient.readOnly(connection, new PublicKey(p.programId), new PublicKey(d.collateralMint)), [connection, p.programId, d.collateralMint]);
  const keys = useMemo(() => ({ pool: new PublicKey(d.pool), collateralMint: new PublicKey(d.collateralMint) }), [d.pool, d.collateralMint]);
  const walletMatches = !!wallet.publicKey && wallet.publicKey.toBase58() === p.linkedWallet;

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/challenges/${p.challengeId}/stake-pool`, { cache: "no-store" }).catch(() => null);
    if (res?.ok) setD(await res.json());
  }, [p.challengeId]);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  const total = d.yes + d.no;
  const odds = stakeMath.yesOdds(d.yes, d.no);
  const open = d.status === "FUNDING" && !!d.closesAt && new Date(d.closesAt) > new Date();
  const mine = d.mine ?? { yes: 0, no: 0 };
  const hasStake = mine.yes + mine.no > 0;
  const won = d.winningSide === "YES" ? mine.yes : d.winningSide === "NO" ? mine.no : 0;
  const canClaim = d.settled && won > 0;
  const canVoidRefund = d.voided && hasStake;
  const canRefund = d.status === "FAILED" && hasStake;
  const blockedHere = side === "YES" ? d.blocked.yes : d.blocked.no;
  // What this stake would return if its side wins, with the pot as it would be after it.
  const after = { yes: d.yes + (side === "YES" ? amount : 0), no: d.no + (side === "NO" ? amount : 0) };
  const ifWins = amount > 0 ? stakeMath.payoutIfWins(after.yes, after.no, side, amount + (side === "YES" ? mine.yes : mine.no)) : 0;

  /** Wallet signs → Solana confirms → GoalFi verifies and records it. */
  async function send(label: string, build: () => Promise<Transaction>, kind: "VAULT_COMMIT" | "VAULT_CLAIM" | "VAULT_REFUND", spendMicro?: bigint, outcome?: 1 | 2) {
    if (!wallet.publicKey) return;
    setError(null);
    setDone(null);
    try {
      setStage("Preparing transaction…");
      const tx = await build();
      setStage("Checking your wallet…");
      const problem = await preflightTransaction(connection, wallet.publicKey, tx, {
        network: NETWORK, symbol: p.collateralSymbol,
        ...(spendMicro ? { spend: { mint: keys.collateralMint, amountMicro: spendMicro, symbol: p.collateralSymbol } } : {}),
      });
      if (problem) return setError(problem);
      setStage("Approve in your wallet…");
      const signature = await wallet.sendTransaction(tx, connection);
      setStage("Confirming on Solana…");
      const conf = await connection.confirmTransaction({ signature, blockhash: tx.recentBlockhash!, lastValidBlockHeight: tx.lastValidBlockHeight! }, "confirmed");
      if (conf.value.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(conf.value.err)}`);
      setStage("Recording…");
      await fetch("/api/transactions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature, marketId: p.marketId, kind, outcome }) });
      setDone(label);
      await refresh();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setStage(null);
    }
  }

  const stake = () => {
    const micro = BigInt(Math.round(amount * 1e6));
    return send(`Staked ${n(amount)} ${p.collateralSymbol} on ${side}.`, () => buildStakeTx(client, { owner: wallet.publicKey!, keys, side, amount: micro }), "VAULT_COMMIT", micro, side === "YES" ? 1 : 2);
  };
  const claim = () => send("Collected. It's in your wallet.", () => buildClaimStakeTx(client, { owner: wallet.publicKey!, keys }), "VAULT_CLAIM");
  const refund = () => send("Your stake is back in your wallet.", () => buildRefundStakeTx(client, { owner: wallet.publicKey!, keys }), "VAULT_REFUND");

  const walletBlock = !p.signedIn ? (
    <Button asChild className="w-full"><Link href={`/login?next=/challenges/${p.slug}`}>Sign in to stake</Link></Button>
  ) : !p.linkedWallet ? (
    <p className="text-sm text-muted-foreground">Link a Solana wallet in <Link className="underline" href="/settings">Settings</Link> to stake.</p>
  ) : (
    <>
      <WalletButton style={{ height: 40, borderRadius: 8, fontSize: 14 }} />
      {wallet.connected && !walletMatches && <p className="text-sm text-warning">Connect the wallet linked to your account ({p.linkedWallet}).</p>}
    </>
  );

  return (
    <div className="space-y-4 rounded-lg border p-5" data-testid="stake-pool">
      <div>
        <h2 className="font-semibold">Stake pool</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {open ? <>Staking closes in <b>{timeRemaining(new Date(d.closesAt!)).replace(/ left$/, "")}</b>. Then the pot opens a YES/NO market at these odds.</>
            : d.status === "CREATING" ? "Opening soon."
            : d.status === "FAILED" ? "This pool didn't start a market, so every stake is returned in full."
            : d.settled || d.voided ? "Settled."
            : d.launched ? <>Staking closed at <b>{formatProbability(odds)} YES</b>. The pot is now this market’s liquidity.</>
            : "Staking has closed. The market is launching…"}
        </p>
      </div>

      {d.status === "FAILED" ? null : total > 0 ? <ProbabilityBar yes={odds} /> : <p className="text-sm text-muted-foreground">No stakes yet. Be the first.</p>}
      <dl className="grid grid-cols-3 gap-2 text-center text-sm tabular">
        <div className="rounded-md bg-muted p-2"><dt className="text-xs text-muted-foreground">Pot</dt><dd className="font-semibold">{n(total)}</dd></div>
        <div className="rounded-md bg-yes-soft p-2"><dt className="text-xs text-muted-foreground">On YES</dt><dd className="font-semibold text-yes">{n(d.yes)}</dd></div>
        <div className="rounded-md bg-no-soft p-2"><dt className="text-xs text-muted-foreground">On NO</dt><dd className="font-semibold text-no">{n(d.no)}</dd></div>
      </dl>
      {hasStake && (
        <p className="text-sm">Your stake: {mine.yes > 0 && <b className="text-yes">{n(mine.yes)} on YES</b>}{mine.yes > 0 && mine.no > 0 && " and "}{mine.no > 0 && <b className="text-no">{n(mine.no)} on NO</b>}</p>
      )}

      {p.pausedReason && <p className="rounded-md bg-no-soft px-3 py-2 text-sm text-no" role="alert"><b>Paused for an emergency.</b> {p.pausedReason}</p>}

      {open && !p.pausedReason && (
        <div className="space-y-3">
          {walletBlock}
          {walletMatches && (
            <>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Side">
                {(["YES", "NO"] as const).map((s) => (
                  <button key={s} type="button" role="radio" aria-checked={side === s} onClick={() => setSide(s)}
                    className={cn("h-10 rounded-md border text-sm font-semibold", side === s ? (s === "YES" ? "border-yes bg-yes-soft text-yes" : "border-no bg-no-soft text-no") : "text-muted-foreground")}>
                    {s === "YES" ? "YES: they’ll do it" : "NO: they won’t"}
                  </button>
                ))}
              </div>
              {blockedHere ? <p className="text-sm text-no">{blockedHere}</p> : (
                <>
                  <div className="flex items-center gap-2">
                    <input type="number" min={1} step="any" value={amount} onChange={(e) => setAmount(Number(e.target.value))}
                      className="h-10 w-28 rounded-md border bg-card px-3 text-sm" aria-label={`Stake in ${p.collateralSymbol}`} />
                    <Button className="flex-1" onClick={stake} disabled={!!stage || !(amount >= 1)}>{stage ?? `Stake ${n(amount)} on ${side}`}</Button>
                  </div>
                  {amount >= 1 && <p className="text-xs text-muted-foreground">If {side} wins with the pot as it is now, you’d get about <b>{n(ifWins)} {p.collateralSymbol}</b>. Odds can still move until staking closes.</p>}
                </>
              )}
            </>
          )}
        </div>
      )}

      {(canClaim || canVoidRefund || canRefund) && !p.pausedReason && (
        <div className="space-y-2">
          {walletBlock}
          {walletMatches && (canRefund
            ? <Button className="w-full" onClick={refund} disabled={!!stage}>{stage ?? `Take back my ${n(mine.yes + mine.no)} ${p.collateralSymbol}`}</Button>
            : <Button className="w-full" onClick={claim} disabled={!!stage}>{stage ?? (canVoidRefund ? "Take back my stake" : "Collect my winnings")}</Button>)}
        </div>
      )}
      {d.settled && hasStake && won === 0 && <p className="text-sm text-muted-foreground">{d.winningSide} won, so your stake went to the winning side.</p>}
      {d.launched && d.market && !d.settled && !d.voided && (
        <Button asChild variant="outline" className="w-full"><Link href={`/markets/${p.slug}`}>Trade the market</Link></Button>
      )}

      {done && <p className="text-sm text-yes" role="status">{done}</p>}
      {error && <p className="text-sm text-no" role="alert">{error}</p>}

      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">How the stake pool works</summary>
        <ul className="mt-2 list-disc space-y-1 pl-4">
          <li>Stake YES or NO (at least 1 {p.collateralSymbol}) until staking closes. Nobody has to fund the market up front.</li>
          <li>When staking closes, the pot opens a YES/NO market at the odds the stakes imply. Up to {d.lpBps / 100}% of it becomes the market’s liquidity, so anyone can trade it.</li>
          <li>After the result, the winning side splits the pot in proportion to their stakes. If you win, you never get back less than you staked.</li>
          <li>If one side gets no stakes, the market doesn’t start and everyone takes their stake back in full.</li>
          <li>GoalFi settles it from the challenge’s verified result. If GoalFi never settles, anyone can refund every stake 14 days after the market closes.</li>
        </ul>
      </details>
    </div>
  );
}
