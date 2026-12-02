import type { NetworkName } from "@goalfi/chain/browser";

/** The Solana network this deployment runs on (set by NEXT_PUBLIC_GOALFI_CLUSTER). */
export const NETWORK: NetworkName = (process.env.NEXT_PUBLIC_GOALFI_CLUSTER ?? "").replace(/["\s]/g, "") === "mainnet-beta" ? "mainnet-beta" : "devnet";
export const IS_MAINNET = NETWORK === "mainnet-beta";
/** The database's name for this network. */
export const DB_CLUSTER = IS_MAINNET ? "MAINNET" : "DEVNET";
