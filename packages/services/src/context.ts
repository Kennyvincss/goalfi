import { DEFAULT_TRUST_MIN_ACCOUNT_DAYS } from "@goalfi/core";
import type { PrismaClient } from "@goalfi/db";
import type { MarketGateway } from "./gateway";
import type { EvidenceStorage } from "./storage";

export interface ServiceContext {
  db: PrismaClient;
  /** null when no market authority is configured: market features are then unavailable. */
  gateway: MarketGateway | null;
  storage: EvidenceStorage;
  appUrl: string;
  now: () => Date;
  /** Minimum account age (days) to join challenges with a market and to count as a community member. Default 7. */
  trustMinAccountDays?: number;
  /**
   * Overrides of markets holding at least this much (USDC) need a second platform admin's approval.
   * Default 100; null turns the rule off.
   */
  overrideApprovalUsdc?: number | null;
  /**
   * When true, a challenge's creator pays the on-chain setup cost of its market from their own wallet
   * (GoalFi's key still creates and owns it). When false (default), GoalFi's key pays.
   */
  creatorPaysMarketSetup?: boolean;
}

export interface Actor {
  id: string;
  username: string;
  role: "USER" | "PLATFORM_ADMIN";
  walletAddress: string | null;
}

export function trustDays(ctx: ServiceContext): number {
  return ctx.trustMinAccountDays ?? DEFAULT_TRUST_MIN_ACCOUNT_DAYS;
}

export function link(ctx: ServiceContext, path: string): string {
  return new URL(path, ctx.appUrl).toString();
}

export const DEFAULT_OVERRIDE_APPROVAL_USDC = 100;
export function overrideApprovalUsdc(ctx: ServiceContext): number | null {
  return ctx.overrideApprovalUsdc === undefined ? DEFAULT_OVERRIDE_APPROVAL_USDC : ctx.overrideApprovalUsdc;
}
