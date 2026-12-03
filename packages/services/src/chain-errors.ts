/**
 * Turn raw Solana RPC errors into one plain sentence for admins (alerts, the admin page, Telegram).
 * The raw text ("Transaction simulation failed… Logs: []. Catch the `SendTransactionError`…") is
 * written for developers and hides what to do.
 */
export function plainChainError(raw: string, authority?: string | null): string {
  const key = authority ? `GoalFi's market key (${authority})` : "GoalFi's market key";
  if (/insufficient funds for (rent|fee)|insufficient lamports|no record of a prior credit|InsufficientFundsForFee/i.test(raw))
    return `${key} is out of SOL, so it can't pay the Solana network fee. Send it at least 0.05 SOL; settlement retries automatically.`;
  if (/blockhash not found|block height exceeded|expired/i.test(raw))
    return "The Solana network didn't process the transaction in time. It retries automatically.";
  if (/429|too many requests|rate limit/i.test(raw))
    return "The Solana RPC is rate-limiting GoalFi. It retries automatically; if this keeps happening, upgrade the RPC plan.";
  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|failed to get/i.test(raw))
    return "Couldn't reach the Solana RPC. It retries automatically; if this keeps happening, check the RPC address.";
  // Unknown: keep the useful head, drop the developer boilerplate.
  return raw.replace(/\s*Logs:\s*\[[\s\S]*$/, "").replace(/\s*Catch the `SendTransactionError`[\s\S]*$/, "").replace(/\s+/g, " ").trim().slice(0, 300);
}
