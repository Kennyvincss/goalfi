import { describe, expect, it } from "vitest";
import { Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction, type Connection } from "@solana/web3.js";
import { authorityContext, prepareCreatorPaidMarket } from "./authority";
import { chainConfig } from "./config";

const RENT = 19_321_280; // what the simulated creation takes from the authority (lamports)
const FEE = 5_000;

/** Just enough of a Connection for preparing the transaction (no network). */
function fakeConnection(authority: PublicKey, opts: { simErr?: unknown } = {}): Connection {
  const balance = 500_000_000;
  return {
    commitment: "confirmed",
    rpcEndpoint: "http://fake",
    getLatestBlockhash: async () => ({ blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k", lastValidBlockHeight: 1000 }),
    getAccountInfo: async () => null,
    getAccountInfoAndContext: async () => ({ context: { slot: 1 }, value: null }),
    getBalance: async (k: PublicKey) => (k.equals(authority) ? balance : 0),
    getFeeForMessage: async () => ({ context: { slot: 1 }, value: FEE }),
    simulateTransaction: async () => ({
      context: { slot: 1 },
      value: opts.simErr
        ? { err: opts.simErr, logs: ["Program log: failed"], accounts: null }
        : { err: null, logs: [], accounts: [{ lamports: balance - RENT - FEE, owner: SystemProgram.programId.toBase58(), data: ["", "base64"], executable: false, rentEpoch: 0 }] },
    }),
  } as unknown as Connection;
}

describe("creator-paid market creation", () => {
  const authority = Keypair.generate();
  const creator = Keypair.generate().publicKey;
  const cfg = chainConfig("devnet", "https://api.devnet.solana.com");
  const params = { onchainId: 123456n, endTs: new Date(Date.now() + 86_400_000), name: "Run 50 km?", initialPriceBps: 5000 };

  it("makes the creator pay the fee and exactly the measured rent, signed by the authority only", async () => {
    const ctx = authorityContext(cfg, fakeConnection(authority.publicKey), authority);
    const prepared = await prepareCreatorPaidMarket(ctx, params, creator);
    expect(prepared.costLamports).toBe(RENT);
    expect(prepared.market.equals(ctx.client.marketPda(params.onchainId))).toBe(true);

    const tx = Transaction.from(Buffer.from(prepared.transaction, "base64"));
    expect(tx.feePayer?.equals(creator)).toBe(true);
    // The authority has signed; the creator hasn't yet (their wallet does that).
    const sigs = new Map(tx.signatures.map((s) => [s.publicKey.toBase58(), s.signature]));
    expect(sigs.get(authority.publicKey.toBase58())).toBeTruthy();
    expect(sigs.get(creator.toBase58())).toBeNull();
    expect(tx.verifySignatures(false)).toBe(true);

    // First real instruction: creator → authority, exactly the rent.
    const transfer = tx.instructions.find((ix) => ix.programId.equals(SystemProgram.programId))!;
    const t = SystemInstruction.decodeTransfer(transfer);
    expect([t.fromPubkey.toBase58(), t.toPubkey.toBase58(), Number(t.lamports)]).toEqual([creator.toBase58(), authority.publicKey.toBase58(), RENT]);
    // The program's create instruction is last; token-account setup is paid by the creator.
    expect(tx.instructions.at(-1)!.programId.equals(cfg.programId)).toBe(true);

    // Tampering (e.g. lowering the payment) breaks the authority's signature.
    const tampered = Transaction.from(Buffer.from(prepared.transaction, "base64"));
    tampered.instructions[1] = SystemProgram.transfer({ fromPubkey: creator, toPubkey: authority.publicKey, lamports: 1 });
    const msg = tampered.serializeMessage();
    const { default: nacl } = await import("tweetnacl");
    expect(nacl.sign.detached.verify(msg, tampered.signatures.find((s) => s.publicKey.equals(authority.publicKey))!.signature!, authority.publicKey.toBytes())).toBe(false);
  });

  it("refuses when the creation itself would fail", async () => {
    const ctx = authorityContext(cfg, fakeConnection(authority.publicKey, { simErr: { InstructionError: [1, { Custom: 6000 }] } }), authority);
    await expect(prepareCreatorPaidMarket(ctx, params, creator)).rejects.toThrow(/would fail/);
  });
});
