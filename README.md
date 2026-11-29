# sol-copybot

A **free-tier** Solana memecoin **copy-trade** bot. It watches "smart money" wallets you choose, detects their swaps on pump.fun, PumpSwap, Raydium, Jupiter (and anything else, since it reads balance changes), runs risk filters, and mirrors the trade.

**It runs in PAPER mode by default.** Paper mode uses real Jupiter quotes and real wallet activity but never sends a transaction. Live mode is locked behind three separate switches (see below).

> ⚠️ Memecoins are mostly a losing game for retail. Most tokens die within days, many are rugs, and the wallets you copy may be bots or may dump on copiers. This bot is a research tool first. Never trade money you can't afford to lose, and start tiny.

---

## Why copy-trading and not sniping?

Sniping new launches is a millisecond race won by paid infrastructure: staked RPC, colocated servers, private block-engine bundles. On free tools you lose that race every time. Copy-trading is more forgiving. If a wallet holds a token for 10+ minutes, arriving 1–3 seconds late costs you a little slippage instead of the whole trade.

## Free setup (≈10 minutes)

1. **Node.js 20+** (22+ also enables the SQLite log): https://nodejs.org
2. **Free RPC (recommended):** sign up at https://dashboard.helius.dev (free plan, no card), copy your API key.
   - The public `api.mainnet-beta.solana.com` also works, but it is rate-limited (you'll see `429` retries) and drops websockets more often.
3. Install and configure:
   ```bash
   git clone https://github.com/Jayyyyy-web/sol-copybot.git
   cd sol-copybot
   npm install
   cp .env.example .env        # then edit RPC_URL / WS_URL with your Helius key
   npm run build
   ```
4. Put wallets in `config/wallets.json` (see "Finding wallets"), set `"enabled": true`.
5. Run paper mode:
   ```bash
   npm run paper                 # Ctrl+C to stop; prints a report on exit
   npm run paper -- --minutes=60 # or stop automatically
   npm run report                # stats from data/*.csv at any time
   ```

### Where to run it for free
- **Your laptop.** Simplest. Latency is fine for copy-trading; keep it plugged in and awake.
- **Oracle Cloud "Always Free"** (Ampere A1 ARM VM, up to 4 cores / 24 GB). Pick a US-East or Frankfurt region (close to many Solana validators and Helius nodes). Install Node, clone, and run under `tmux` or `pm2`.
- **Google Cloud free tier** (e2-micro in us-east1/us-central1/us-west1) also works for a couple of wallets.
- Avoid serverless (Lambda, Vercel): it can't hold a websocket open.

## How it works

```
wallets.json ──► websocket logsSubscribe(mentions: wallet)   (WATCH_MODE=poll → getSignaturesForAddress)
                    │
                    ▼
            getParsedTransaction ──► parser.ts: pre/post SOL + token balances → BUY/SELL, mint, size, venue
                    │
     BUY ───► risk.ts (max position, max open, daily loss cap, cooldowns)
                    │
                    ▼
             filters.ts (mint & freeze authority revoked, liquidity, top holders, token age, price impact)
                    │
                    ▼
             executor.ts  PAPER: Jupiter quote after simulated latency − extra slippage − fee
                          LIVE : Jupiter swap tx, signed locally, optional priority fee / Jito tip
                    │
     exit monitor every N s: take profit · stop loss · time stop · tracked wallet sold
                    │
                    ▼
             data/detections.csv, data/trades.csv (+ data/copybot.sqlite on Node 22.5+)
```

Every detection logs **latency**: `notify_lag_ms` (block time → websocket notification), `fetch_ms` (time to fetch the parsed tx), `total_lag_ms`, and `slot_lag` (how many slots behind the tip we were). Block time has 1-second resolution, so single readings are ±1 s; look at the p50/p90 in `npm run report`.

## Configuration (`config/settings.json`)

| Section | Key | Default | Meaning |
|---|---|---|---|
| trading | positionSizeSol | 0.05 | SOL per copied buy |
| | maxPositionSizeSol | 0.1 | hard cap per trade |
| | maxOpenPositions | 3 | concurrent positions |
| | minWalletBuySol | 0.2 | ignore the tracked wallet's buys smaller than this (noise/tests) |
| | copySells | true | allow selling when the wallet sells |
| filters | requireMintAuthorityRevoked / requireFreezeAuthorityRevoked | true | basic rug protection |
| | minLiquidityUsd | 10000 | from Jupiter price API, DexScreener fallback |
| | maxTopHolderPct / maxTop10HolderPct | 20 / 50 | % of supply held by the largest wallets, **excluding pool/bonding-curve PDAs** |
| | minTokenAgeMinutes / maxTokenAgeHours | 5 / 168 | skip brand-new launches and stale tokens |
| | maxPriceImpactPct | 5 | measured ourselves: our-size quote vs a 10x smaller quote |
| | allowUnknownLiquidity / allowUnknownAge / allowUnknownHolders | false | what to do when the APIs don't know (the public RPC rate-limits `getTokenLargestAccounts`, so holder checks need a free Helius key) |
| risk | dailyLossCapSol | 0.2 | stop buying after this realized loss (UTC day) |
| | cooldownSecondsPerMint / cooldownSecondsAfterLoss | 1800 / 300 | |
| exits | takeProfitPct / stopLossPct / timeStopMinutes | 50 / 25 / 30 | 0 disables each one |
| | followWalletSell | true | exit when the copied wallet sells that mint |
| paper | simulatedLatencyMs | 1500 | delay before taking the quote (models send + land time) |
| | extraSlippageBps | 100 | haircut on top of the quote (models MEV / price moving) |
| | networkFeeSol | 0.000105 | base + small priority fee per tx |
| live | slippageBps, priorityFeeLamports, useJito, jitoTipLamports | 300, 0, false, 0 | all extras off by default |

`.env` keys: `RPC_URL`, `WS_URL`, `JUPITER_API` (default `https://lite-api.jup.ag`, free), `MODE`, `DATA_DIR`, `WATCH_MODE=ws|poll`, `POLL_MS` (poll interval, default 2000), `BACKFILL_MS` (re-check recent signatures to catch dropped websocket messages, default 30000, 0 = off), `FACTS_TIMEOUT_MS` (time budget for filter lookups, default 2500), `WALLETS_FILE`, `SETTINGS_FILE`.

## Finding wallets to follow

1. **Free explorers / dashboards:** GMGN.ai, Cielo, Birdeye "top traders", Solscan, Dune dashboards for pump.fun. Look at a token that did well and check who bought early **and** sold well, repeatedly, across many tokens.
2. **Built-in sampler:** `npm run find-wallets -- --sample=150` lists the most active traders in recent pump.fun / PumpSwap transactions. Most will be bots; it's just a starting list.
3. **Vet every wallet with a replay before copying:**
   ```bash
   npm run replay -- <WALLET> --limit=500 --penalty=3
   ```
   It pulls the wallet's recent history from the free RPC, pairs buys with sells, and prints the wallet's own PnL and a **copier estimate** (every entry 3% worse, every exit 3% worse). Good candidates: positive copier PnL over 50+ round trips, median hold of several minutes or more, not just one lucky token. Red flags: holds under 1 minute (bots: you can't keep up), huge win counts with tiny sizes (wash/bot), or profits from one token.
4. Re-check wallets weekly. Public "smart money" gets crowded, and some KOL wallets deliberately dump on followers.

## Live mode (real money, off by default)

Live trading needs **all three**:
1. `MODE=live` in your local `.env`
2. `CONFIRM_LIVE=I_UNDERSTAND_I_CAN_LOSE_IT_ALL` in your local `.env`
3. the `--live` flag: `npm run live`

It reads `PRIVATE_KEY` (base58) **only from your local `.env`**, which is git-ignored. Use a **fresh burner wallet** with a small balance. Never paste your key anywhere else, never commit `.env`, and never share it with anyone (including AI assistants).

Optional speed-ups, both off by default: `live.priorityFeeLamports` (Jupiter sets a priority fee up to this cap) and `live.useJito` + `live.jitoTipLamports` (sends through Jito's public block engine with a tip; the endpoint is free, the tip is not).

## Measured latency (public RPC, no key, Nov 2026)

Paper runs against two very active public pump.fun/PumpSwap traders, running from a cloud box:

| | p50 | p90 |
|---|---|---|
| wallet's block → websocket notification | ~1.2 s | ~1.5 s |
| + fetching the parsed tx | ~0.4 s | ~1.2 s |
| **total detection lag** | **~1.6–1.8 s** | **~1.9–2.5 s** |
| slot lag at detection | 0 slots | 2–4 slots |
| filter checks (parallel, capped) | ~1.2 s | |

The websocket dropped a few messages; the 30 s backfill picked them up (too late to copy a buy, still fine for following a sell). A free Helius key should be somewhat faster and won't 429 as much.

## Honest limitations

- **Latency:** on free RPC expect roughly 1–3 s from the wallet's block to our detection, plus ~1–2 s to land our own tx. Paid bots react in the same slot. You will always buy after the wallet, and often after other copiers, at a worse price.
- **Free-tier limits:** the public RPC rate-limits (429s) and drops websockets; Helius free has monthly credits. Following more than ~5–10 active wallets will hit limits. Very active bot wallets burn credits fast.
- **MEV / sandwiching:** memecoin swaps with loose slippage get sandwiched. Keep `slippageBps` tight; Jito bundles help but cost tips.
- **Rugs and honeypots:** the filters cut the obvious ones (mint/freeze authority, concentration, liquidity) but can't catch everything: dev wallets split across many addresses, bundled launches, LP pulls, Token-2022 transfer hooks/fees.
- **Paper ≠ live:** paper fills use a Jupiter quote after a simulated delay. Real fills can be worse (failed txs, price moving while landing). Treat paper PnL as an upper bound.
- **Exit monitoring** polls Jupiter every `pollSeconds`; fast dumps can blow straight through your stop.
- **Copy targets may be adversarial:** some known wallets buy, wait for copiers, then sell into them.
- **Start tiny:** months of paper data → then live with ~0.01–0.05 SOL per trade on a burner wallet.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | compile TypeScript to `dist/` |
| `npm test` | unit tests for the parser, filters, risk, exits, mode lock and replay pairing |
| `npm run paper [-- --minutes=N]` | run the bot in paper mode |
| `npm run live` | live mode (only if `.env` also enables it) |
| `npm run report [-- <dataDir>]` | PnL, win rate, drawdown, exit reasons, detection latency p50/p90, skip reasons |
| `npm run replay -- <WALLET>` | historical replay / wallet vetting on the free RPC |
| `npm run find-wallets` | sample recent pump.fun activity for candidate wallets |

## Files

`src/parser.ts` swap detection · `src/watcher.ts` websocket/poll watcher · `src/filters.ts` token filters · `src/tokenInfo.ts` on-chain + API facts · `src/risk.ts` sizing/caps/cooldowns · `src/exits.ts` TP/SL/time stop · `src/executor.ts` paper & live fills · `src/jupiter.ts` free Jupiter API · `src/store.ts` CSV/SQLite · `src/report.ts` CLI report · `src/replay.ts` history replay · `src/findWallets.ts` wallet sampler.

Not financial advice. MIT licensed.
