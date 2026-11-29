import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSwap } from "../src/parser";
import { pairRoundTrips } from "../src/replay";
import { airdrop, jupSell, MEME, pumpBuy, WALLET, WSOL } from "./fixtures";

test("parses a pump.fun buy from balance changes", () => {
  const ev = parseSwap(pumpBuy(), WALLET)!;
  assert.equal(ev.side, "buy");
  assert.equal(ev.mint, MEME);
  assert.equal(ev.dex, "pumpfun");
  assert.equal(ev.tokenAmount, 1_000_000);
  assert.ok(Math.abs(ev.quoteAmount - 1.002) < 1e-9, `fee must be excluded, got ${ev.quoteAmount}`);
  assert.equal(ev.quoteMint, WSOL);
});

test("parses a Jupiter sell and prefers the inner venue label order", () => {
  const ev = parseSwap(jupSell(), WALLET)!;
  assert.equal(ev.side, "sell");
  assert.equal(ev.tokenAmount, 500_000);
  assert.ok(Math.abs(ev.quoteAmount - 0.75) < 1e-9);
  assert.equal(ev.dex, "orca"); // routed through Orca inside Jupiter
});

test("WSOL token-account changes count as SOL", () => {
  const tx = pumpBuy();
  // pay with WSOL instead of native SOL
  tx.meta!.postBalances = [5_000_000_000 - 5000, 0, 1];
  tx.meta!.preTokenBalances!.push({ accountIndex: 4, mint: WSOL, owner: WALLET, uiTokenAmount: { amount: "2000000000", decimals: 9 } });
  tx.meta!.postTokenBalances!.push({ accountIndex: 4, mint: WSOL, owner: WALLET, uiTokenAmount: { amount: "1000000000", decimals: 9 } });
  const ev = parseSwap(tx, WALLET)!;
  assert.equal(ev.side, "buy");
  assert.ok(Math.abs(ev.quoteAmount - 1) < 1e-9);
});

test("ignores airdrops, failed txs, other wallets and tiny swaps", () => {
  assert.equal(parseSwap(airdrop(), WALLET), null);
  const failed = pumpBuy(); failed.meta!.err = { InstructionError: [0, "Custom"] };
  assert.equal(parseSwap(failed, WALLET), null);
  assert.equal(parseSwap(pumpBuy(), "Someone1111111111111111111111111111111111111"), null);
  assert.equal(parseSwap(pumpBuy(), WALLET, 5), null);
});

test("pairs buys and sells into FIFO round trips", () => {
  const buy = parseSwap(pumpBuy(), WALLET)!;
  const sell = parseSwap(jupSell(), WALLET)!;
  const { trips, open } = pairRoundTrips([sell, buy]);
  assert.equal(trips.length, 1);
  assert.ok(Math.abs(trips[0].buySol - 0.501) < 1e-9); // half the position's cost
  assert.ok(Math.abs(trips[0].sellSol - 0.75) < 1e-9);
  assert.ok(Math.abs(open.get(MEME)!.tokens - 500_000) < 1e-6);
});

test("handles relayed (version-1 style) txs where the wallet is not the fee payer", () => {
  const tx = pumpBuy();
  const RELAYER = "Re1ayer111111111111111111111111111111111111";
  tx.transaction.message.accountKeys = [{ pubkey: RELAYER, signer: true }, { pubkey: WALLET, signer: true }, { pubkey: "Poo1111111111111111111111111111111111111111" }];
  tx.meta!.preBalances = [1_000_000_000, 5_000_000_000, 0];
  tx.meta!.postBalances = [1_000_000_000 - 5000, 5_000_000_000 - 1_002_000_000, 0];
  const ev = parseSwap(tx, WALLET)!;
  assert.equal(ev.side, "buy");
  assert.ok(Math.abs(ev.quoteAmount - 1.002) < 1e-9);
});
