"use client";

import { NETWORK } from "@/lib/network";
import { useMemo, useState } from "react";
import { PublicKey, Transaction } from "@solana/web3.js";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletButton } from "@/components/wallet/wallet-button";
import { buildDepositLiquidityTx, PmAmmClient, preflightTransaction } from "@goalfi/chain/browser";
import { friendlyError } from "@/app/markets/[slug]/live-market";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { useAction } from "./use-action";

interface Props {
  challengeId: string;
  marketId: string;
  status: string;
  lastError: string | null;
  marketAddress: string | null;
  authority: string;
  programId: string;
  collateralMint: string;
  collateralSymbol: string;
  fundedMicro: string;
  targetMicro: string;
  canManage: boolean;
  isCreator: boolean;
  linkedWallet: string | null;
  /** Set while the emergency stop is on: funding and retries are paused. */
  pausedReason?: string | null;
  /** The creator pays the market's one-off setup cost from their wallet (GoalFi's key still creates it). */
  creatorPays?: boolean;
  /** A stake pool: stakers fund the market, so there's no liquidity step. */
  stakePool?: boolean;
}

const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
const sol = (lamports: number) => (lamports / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });

/** Shown while a challenge's market is being created or waiting for initial liquidity. */
export function MarketSetupPanel(p: Props) {
  const { run, busy, error, setError } = useAction();
  const { connection } = useConnection();
  const wallet = useWallet();
  const [stage, setStage] = useState<string | null>(null);
  const funded = Number(p.fundedMicro) / 1e6;
  const target = Number(p.targetMicro) / 1e6;
  const remaining = Math.max(0, target - funded);
  const [amount, setAmount] = useState(remaining);
  const client = useMemo(() => PmAmmClient.readOnly(connection, new PublicKey(p.programId), new PublicKey(p.collateralMint)), [connection, p.programId, p.collateralMint]);
  const walletMatches = wallet.publicKey && p.linkedWallet === wallet.publicKey.toBase58();
  const [prepared, setPrepared] = useState<{ transaction: string; costLamports: number; lastValidBlockHeight: number } | null>(null);

  /** Creator-paid setup, step 1: get a transaction from GoalFi (already signed by its key) and show the cost. */
  async function prepare() {
    setError(null);
    setStage("Working out the cost…");
    try {
      const res = await fetch(`/api/challenges/${p.challengeId}/market/prepare`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return setError(data.error ?? "Couldn’t prepare the market. Try again in a moment.");
      if (data.alreadyCreated) return void location.reload(); // already on Solana: GoalFi has recorded it
      setPrepared({ transaction: data.transaction, costLamports: data.costLamports, lastValidBlockHeight: data.lastValidBlockHeight });
    } finally {
      setStage(null);
    }
  }

  /** Step 2: the creator's wallet pays the setup cost and sends it; then GoalFi records the market. */
  async function payAndCreate() {
    if (!wallet.publicKey || !prepared) return;
    setError(null);
    try {
      const tx = Transaction.from(fromBase64(prepared.transaction));
      setStage("Checking your wallet…");
      const have = await connection.getBalance(wallet.publicKey, "confirmed");
      if (have < prepared.costLamports + 20_000)
        return setError(`Setting up this market needs about ${sol(prepared.costLamports + 10_000)} SOL, and your wallet has ${sol(have)} SOL.`);
      const problem = await preflightTransaction(connection, wallet.publicKey, tx, { network: NETWORK });
      if (problem) return setError(problem);
      setStage("Approve in your wallet…");
      const signature = await wallet.sendTransaction(tx, connection);
      setStage("Confirming on Solana…");
      const conf = await connection.confirmTransaction({ signature, blockhash: tx.recentBlockhash!, lastValidBlockHeight: prepared.lastValidBlockHeight }, "confirmed");
      if (conf.value.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(conf.value.err)}`);
      setStage("Recording…");
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`/api/challenges/${p.challengeId}/market/confirm`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
        if (res.ok) break;
        if (res.status !== 409 || i === 4) {
          setError("The market was created, but GoalFi hasn’t seen it yet. It will appear within a minute; refresh then.");
          break;
        }
        await new Promise((ok) => setTimeout(ok, 2000));
      }
      setPrepared(null);
      location.reload();
    } catch (e) {
      setPrepared(null); // a fresh transaction is needed after most failures (e.g. it expired)
      setError(friendlyError(e));
    } finally {
      setStage(null);
    }
  }

  async function fund() {
    if (!wallet.publicKey || !p.marketAddress) return;
    setError(null);
    try {
      setStage("Preparing transaction…");
      const tx = await buildDepositLiquidityTx(client, {
        owner: wallet.publicKey,
        keys: { market: new PublicKey(p.marketAddress), authority: new PublicKey(p.authority), collateralMint: new PublicKey(p.collateralMint) },
        amount: BigInt(Math.round(amount * 1e6)),
      });
      setStage("Checking your wallet…");
      const problem = await preflightTransaction(connection, wallet.publicKey, tx, {
        network: NETWORK,
        spend: { mint: new PublicKey(p.collateralMint), amountMicro: BigInt(Math.round(amount * 1e6)), symbol: p.collateralSymbol },
      });
      if (problem) {
        setError(problem);
        return;
      }
      setStage("Approve in your wallet…");
      const signature = await wallet.sendTransaction(tx, connection);
      setStage("Confirming on Solana…");
      await connection.confirmTransaction({ signature, blockhash: tx.recentBlockhash!, lastValidBlockHeight: tx.lastValidBlockHeight! }, "confirmed");
      setStage("Verifying…");
      await run("/api/transactions", { json: { signature, marketId: p.marketId, kind: "DEPOSIT_LIQUIDITY" } });
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setStage(null);
    }
  }

  if (p.status === "CREATING" && p.creatorPays && !p.lastError) {
    return (
      <div className="space-y-3 rounded-lg border p-5">
        <h2 className="font-semibold">{p.stakePool ? "Open the stake pool on Solana" : "Set up the market on Solana"}</h2>
        {p.pausedReason ? <p className="text-sm text-no" role="alert">Paused for an emergency: {p.pausedReason}</p>
          : !p.isCreator ? <p className="text-sm text-muted-foreground">Waiting for the creator to set up the market.</p>
          : (
            <>
              {p.stakePool ? (
                <p className="text-sm text-muted-foreground">
                  Opening a stake pool needs a small one-off storage deposit in SOL from your wallet. It also covers launching the pool’s market when staking
                  closes. You don’t fund any {p.collateralSymbol}: the stakers’ pot becomes the market’s liquidity. GoalFi’s key co-signs, so only GoalFi can
                  settle it, according to the challenge’s rules.
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Creating a market on Solana needs a small one-off storage deposit, paid in SOL from your wallet. GoalFi’s key co-signs, so only GoalFi can
                  settle the market, according to the challenge’s rules. After this, you fund it with {p.collateralSymbol}.
                </p>
              )}
              <WalletButton style={{ height: 40, borderRadius: 8, fontSize: 14 }} />
              {wallet.connected && !walletMatches && <p className="text-sm text-warning">Connect the wallet linked to your account ({p.linkedWallet ?? "none: link one in Settings"}).</p>}
              {walletMatches && !prepared && <Button onClick={prepare} disabled={!!stage}>{stage ?? (p.stakePool ? "Open the stake pool" : "Set up the market")}</Button>}
              {walletMatches && prepared && (
                <div className="space-y-2 rounded-md bg-muted p-3 text-sm">
                  <p>Setup cost: <b>{sol(prepared.costLamports)} SOL</b>, plus a network fee of about 0.00001 SOL. It goes from your wallet; {p.stakePool ? "Solana holds it as the pool’s and its market’s storage deposit (GoalFi’s key passes on the market part when it launches it)." : "GoalFi doesn’t keep it, Solana holds it as the market’s storage deposit."}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={payAndCreate} disabled={!!stage}>{stage ?? `Pay ${sol(prepared.costLamports)} SOL and ${p.stakePool ? "open the pool" : "create the market"}`}</Button>
                    <Button variant="ghost" onClick={() => setPrepared(null)} disabled={!!stage}>Cancel</Button>
                  </div>
                </div>
              )}
            </>
          )}
        {error && <p className="text-sm text-no" role="alert">{error}</p>}
      </div>
    );
  }

  if (p.status === "CREATING") {
    return (
      <div className="space-y-3 rounded-lg border p-5">
        <h2 className="font-semibold">{p.stakePool ? "Opening the stake pool" : "Creating the on-chain market"}</h2>
        {p.lastError
          ? <p className="text-sm text-no">Setting up the market didn’t work.{p.canManage ? ` Details: ${p.lastError}` : " GoalFi will try again; nothing is needed from you."}</p>
          : <p className="text-sm text-muted-foreground">Waiting for Solana confirmation…</p>}
        {p.pausedReason && <p className="text-sm text-no" role="alert">Paused for an emergency: {p.pausedReason}</p>}
        {p.canManage && !p.pausedReason && <Button onClick={() => run(`/api/challenges/${p.challengeId}/retry-market`)} disabled={busy}>{busy ? "Retrying…" : "Retry market creation"}</Button>}
        {error && <p className="text-sm text-no">{error}</p>}
      </div>
    );
  }

  return (
    <div className="space-y-4 rounded-lg border p-5">
      <div>
        <h2 className="font-semibold">Fund the market to go live</h2>
        <p className="mt-1 text-sm text-muted-foreground">The market exists on-chain. The challenge is published once {target} {p.collateralSymbol} of initial liquidity is confirmed.</p>
      </div>
      <div>
        <div className="mb-1 flex justify-between text-sm tabular"><span>{funded.toLocaleString()} / {target.toLocaleString()} {p.collateralSymbol}</span><span>{Math.round((funded / target) * 100)}%</span></div>
        <Progress value={target ? funded / target : 0} tone="yes" />
      </div>
      {p.pausedReason ? (
        <p className="rounded-md bg-no-soft px-3 py-2 text-sm text-no" role="alert"><b>Paused for an emergency.</b> {p.pausedReason} Funding opens again when GoalFi resumes.</p>
      ) : p.isCreator ? (
        <div className="space-y-3">
          <WalletButton style={{ height: 40, borderRadius: 8, fontSize: 14 }} />
          {wallet.connected && !walletMatches && <p className="text-sm text-warning">Connect the wallet linked to your account ({p.linkedWallet ?? "none: link one in Settings"}).</p>}
          {walletMatches && (
            <div className="flex flex-wrap items-center gap-2">
              <input type="number" min={1} step="any" value={amount} onChange={(e) => setAmount(Number(e.target.value))} className="h-10 w-32 rounded-md border bg-card px-3 text-sm" aria-label={`Amount in ${p.collateralSymbol}`} />
              <Button onClick={fund} disabled={!!stage || busy || amount <= 0}>{stage ?? `Deposit ${p.collateralSymbol}`}</Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">Deposits go straight into the pm-AMM pool via the official SDK. You receive LP shares and can withdraw remaining liquidity later.</p>
        </div>
      ) : <p className="text-sm text-muted-foreground">Waiting for the creator to fund the market.</p>}
      {error && <p className="text-sm text-no" role="alert">{error}</p>}
    </div>
  );
}
