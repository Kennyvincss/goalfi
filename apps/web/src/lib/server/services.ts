import "server-only";
import { prisma } from "@goalfi/db";
import { resolveAppUrl, storageFromEnv, type Actor, type MarketGateway, type ServiceContext } from "@goalfi/services";
import { createChainGateway } from "@goalfi/services/chain-gateway";
import type { SessionUser } from "./auth";

let gateway: MarketGateway | null | undefined;
function getGateway(): MarketGateway | null {
  if (gateway === undefined) {
    try {
      gateway = createChainGateway(process.env);
    } catch (e) {
      console.error("[chain] gateway disabled:", (e as Error).message);
      gateway = null;
    }
  }
  return gateway;
}

let ctx: ServiceContext | undefined;
export function services(): ServiceContext {
  ctx ??= {
    db: prisma,
    gateway: getGateway(),
    storage: storageFromEnv(process.env),
    appUrl: resolveAppUrl(process.env).url,
    now: () => new Date(),
    // Days before an account can join challenges with a market / count as a community member (default 7).
    trustMinAccountDays: process.env.TRUST_MIN_ACCOUNT_DAYS?.trim() ? Math.max(0, Number(process.env.TRUST_MIN_ACCOUNT_DAYS)) : undefined,
    // Overrides of markets holding this much USDC or more need a second platform admin (default 100; "off" disables).
    overrideApprovalUsdc: overrideThreshold(process.env.GOALFI_OVERRIDE_APPROVAL_USDC),
    // The challenge creator pays the market's one-off setup cost from their wallet (set "off" to have GoalFi's key pay).
    creatorPaysMarketSetup: (process.env.GOALFI_CREATOR_PAYS_MARKET_SETUP ?? "").trim().toLowerCase() !== "off",
  };
  return ctx;
}

function overrideThreshold(raw: string | undefined): number | null | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === "off") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function actorOf(u: SessionUser): Actor {
  return { id: u.id, username: u.username, role: u.role, walletAddress: u.walletAddress };
}
