# sol-copybot

A **free-tier** Solana memecoin **copy-trade** bot. It watches "smart money" wallets you choose, detects their swaps on pump.fun, PumpSwap, Raydium, Jupiter (and anything else, since it reads balance changes), runs risk filters, and mirrors the trade.

**It runs in PAPER mode by default.** Paper mode uses real Jupiter quotes and real wallet activity but never sends a transaction. Live mode is locked behind three separate switches (see below).

> ⚠️ Memecoins are mostly a losing game for retail. Most tokens die within days, many are rugs, and the wallets you copy may be bots or may dump on copiers. This bot is a research tool first. Never trade money you can't afford to lose, and start tiny.

---

## Why copy-trading and not sniping?

Sniping new launches is a millisecond race won by paid infrastructure: staked RPC, colocated servers, private block-engine bundles. On free tools you lose that race every time. Copy-trading is more forgiving. If a wallet holds a token for 10+ minutes, arriving 1–3 seconds late costs you a little slippage instead of the whole trade.

## Veteran-coin mode (default since Nov 30 2026)

Live paper results and strict replays showed that copying buys of brand-new launch-curve coins loses: being ~1-2 s late costs 5-28% on entry. So by default the bot now:

- **skips buys on launch curves**: `trading.skipDexes` = `["pumpfun", "raydium-launchlab"]` (logged as `[skip] dex pumpfun`). Set it to `[]` to copy everything again.
- **sells in the same proportions as the wallet**: `trading.proportionalSells` = `true`. If the wallet sells 40% of its bag, the bot sells 40% of its position (logged as `wallet_sold_partial`); a sell of 95% or more, or one where the wallet's remaining balance is unknown, closes the position.
- repo defaults `filters.minTokenAgeMinutes` = 60 and `filters.minLiquidityUsd` = 10000.

Older settings.json files without these keys get `skipDexes` and `proportionalSells` defaults automatically. This is a paper experiment: in replays on established coins it lost less than first-sell exits, but no wallet was clearly profitable yet.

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
   logs show a swap program? ──► getTransaction (jsonParsed) ──► parser.ts: pre/post SOL + token balances → BUY/SELL, mint, size, venue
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

`.env` keys: `RPC_URL`, `WS_URL`, `RPC_URL_BACKUP`, `WS_URL_BACKUP` (and `_2`), `RPC_URLS` / `WS_URLS`, `JUPITER_API` (default `https://lite-api.jup.ag`, free), `MODE`, `DATA_DIR`, `WATCH_MODE=ws|poll`, `POLL_MS` (poll interval, default 2000), `FACTS_TIMEOUT_MS` (time budget for filter lookups, default 2500), `WALLETS_FILE`, `SETTINGS_FILE`, plus the credit-saver and failover knobs below. Every one is optional and documented in `.env.example`.

## Saving Helius credits

Helius free = **1,000,000 credits/month**. Every standard RPC call costs 1 credit (`getTransaction`, `getSignaturesForAddress`, `getSlot`, `getAccountInfo`, `getTokenLargestAccounts`, `getMultipleAccounts`...); `getProgramAccounts` and DAS calls cost 10; websockets cost 2 credits per 0.1 MB streamed ([Helius credits docs](https://www.helius.dev/docs/billing/credits)). Jupiter and DexScreener are free and don't touch Helius.

### Daily budget: use the whole month, not a fraction of it

The free credits reset every month, so the bot is built to **spend** about 1M/month on speed instead of hoarding them. `HELIUS_DAILY_CREDIT_BUDGET` [30000] is a rolling 24 h budget (30k × 31 days = 930k). The bot keeps a per-minute credit count and picks a mode:

| Mode | When | What changes |
|---|---|---|
| normal | under budget | everything at full speed (defaults below) |
| saver | >85% of the 24 h budget used, or the last hour used >1.5× its hourly share | reconcile every 5 min (60 s with a position), slot poll ≥2 min, lazy holder check, slower fetch retries, missed txs fetched only with an open position |
| strict | 24 h budget used up | only reconciles after a websocket gap or for wallets you hold a position from (every 2 min), no slot poll |

Mode changes are logged (`[budget] normal → saver ...`) and the minute usage line ends with `budget normal: 12345/30000 last 24h`. Typical normal-mode use with 3 active wallets is about 800–1,000 credits/hour (≈20–25k/day). The Alchemy/Chainstack failover is unchanged; only Helius calls count against the budget.

### What the extra credits buy

| Knob [default] | What it does |
|---|---|
| `WS_COMMITMENT` [processed] | The websocket notifies at "processed" instead of "confirmed": about 0.6 s earlier (measured p50 609 ms, p90 806 ms). Repeated notifications are ignored. |
| `FETCH_FIRST_DELAY_MS` [400] / `FETCH_RETRY_MS` [200] / `FETCH_MAX_MS` [4000] | `getTransaction` only serves confirmed txs, so after a processed ping the bot waits 400 ms, then retries every 200 ms for up to 4 s (was 300/600/900 ms… steps). |
| `MAX_FETCH_ATTEMPTS` [3] | A signature that still can't be fetched after 3 rounds (e.g. a dropped tx) is given up for good. Nothing retries forever. |
| `EXIT_POLL_MS` [5000] | Open positions are re-priced every 5 s instead of 10 s (Jupiter quotes, free; rounds never overlap). The wallets' median hold is ~30 s, so this matters. |
| `RECONCILE_MS` [30000] / `RECONCILE_OPEN_MS` [15000] / `RECONCILE_AFTER_GAP` [true] | The "did the websocket miss anything?" re-check runs every 30 s per wallet (15 s while you hold a position from it) and after every reconnect. Everything missed is fetched and logged (missed sells still close positions). |
| `SLOT_POLL_MS` [30000] | `getSlot` for the slot-lag stat only. `0` = off. |
| `LAZY_HOLDER_CHECK` [false] | The holder check (2 calls) runs alongside the other filters, so it adds no time. `true` = only after every other filter passed (saver mode does this automatically). |

### Credit savers that stay on

| Saver | What it does |
|---|---|
| `PREFILTER_LOGS` [true] | The websocket already sends the tx's program logs. If they only show transfers / token-account housekeeping / fees, the tx can't be a swap and isn't fetched. |
| one `getTransaction` | Raw `getTransaction` (jsonParsed, version-1 aware) instead of web3.js, which rejected newer tx versions and retried up to 10 times per tx. |
| `FREE_AUTHORITY_CHECK` [true] | Mint/freeze authority come from Jupiter's free token audit; `getAccountInfo` only when Jupiter doesn't know the token. |
| caches (`MINT_INFO_TTL_MS`, `HOLDERS_TTL_MS`, `FACTS_TTL_MS`, `CACHE_MAX_MINTS`) | Per-mint LRU caches: authorities 1 h, holders 5 min, other facts 1 min. |
| `REJECT_TTL_MS` [300000] / `HARD_REJECT_TTL_MS` [3600000] | If a token failed the filters, repeat buys of it by the wallet are skipped with zero calls for 5 min (1 h if the mint/freeze authority is live). |
| `trading.minWalletBuySol` [0.2] in settings.json | The wallet's tiny/dust buys are skipped before any filter call. |

Every minute the bot prints a usage line, and `npm run report` shows the same from `data/rpc_usage.csv`:

```
[rpc] 33 calls (130/h: getSlot 59, getTransaction 55, getSignaturesForAddress 16) | est Helius credits 130/h ≈ 3120/day → 1000k lasts ~320 days | ws 0.04 MB | http mainnet.helius-rpc.com ws mainnet.helius-rpc.com | failovers 0
```

Measured on 29 Nov 2026, following one busy wallet for 15 minutes side by side with the previous version: **old ≈ 6,000 calls/hour** (getSlot every 2 s, plus version-1 transactions that web3.js couldn't read being retried 10× on arrival and again every 30 s), **new ≈ 130–160 calls/hour**, with every one of the wallet's swaps still detected live over the websocket (1–3 s lag).

The estimate counts only calls sent to a Helius URL (calls served by a backup cost Helius nothing). Compare it with the usage graph on your Helius dashboard now and then.

## Backup RPC (automatic failover)

List up to three endpoints in `.env`. HTTP calls always go to the first endpoint that isn't backing off, so when the primary recovers the bot goes back to it by itself.

- **429 / timeouts / 5xx / connection errors** → that endpoint backs off 60 s (doubling, max 15 min) and the call is retried on the next one immediately.
- **Out of credits / key refused** (401/403, "max usage", "credits") → backs off 30 min.
- **A method one endpoint refuses** (e.g. the public RPC blocks `getTokenLargestAccounts`) → only that method skips that endpoint.
- **Websocket**: errors, closes, unanswered pings, an unanswered `logsSubscribe`, or 2 reconciles in a row that find txs the socket never delivered → reconnect to the next websocket, then reconcile once to cover the gap. On a backup it tries the primary again every 10 min.
- `https://api.mainnet-beta.solana.com` is always the last resort (set `RPC_PUBLIC_FALLBACK=false` to drop it).

### Recommended free backup: Alchemy

Free plan: 30M compute units/month, 15 requests/s, no card, Solana HTTP + websocket (`logsSubscribe`) and every method this bot uses ([pricing](https://www.alchemy.com/pricing), [CU costs](https://www.alchemy.com/docs/reference/compute-unit-costs)). `getTransaction` costs 40 CU, so 30M CU ≈ 750k transaction fetches a month, far more than a backup needs. Websockets are billed per byte (0.0002 CU/byte).

1. Sign up at https://dashboard.alchemy.com/signup (free).
2. **Create new app** → chain **Solana** → network **Mainnet**.
3. Copy the API key and add to `.env`:
   ```
   RPC_URL_BACKUP=https://solana-mainnet.g.alchemy.com/v2/YOUR_ALCHEMY_KEY
   WS_URL_BACKUP=wss://solana-mainnet.streaming.alchemy.com/v2/YOUR_ALCHEMY_KEY
   ```
   (In Asia, the Tokyo websocket `wss://solana-mainnet-tyo.streaming.alchemy.com/v2/YOUR_ALCHEMY_KEY` is closer.)
4. Restart the bot. The startup lines show the failover order.

### Optional second backup: Chainstack Developer

Free: 3M request units/month, Solana mainnet 5 requests/s, websockets included ([pricing](https://chainstack.com/pricing/), [limits](https://docs.chainstack.com/docs/limits)). It doesn't serve `getTokenLargestAccounts` on free nodes; the bot routes that one call elsewhere automatically. Sign up at https://console.chainstack.com, create a project, **Join network** → Solana Mainnet → Global node, then copy the HTTPS and WSS endpoints into `RPC_URL_BACKUP_2` / `WS_URL_BACKUP_2`.

Others checked (29 Nov 2026): QuickNode's free plan is now a one-month trial (10M credits); dRPC's keyless free tier returns "chain is not available on free plan" for Solana; Ankr's public Solana endpoint needs a paid key; Syndica retired its self-serve RPC in Feb 2026; Shyft free has unlimited credits at 10 req/s but serves no holder lookups (0 index req/s); PublicNode (`solana-rpc.publicnode.com`) works keyless for HTTP but blocks `getTokenLargestAccounts` and didn't answer `logsSubscribe` in our test.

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

The websocket dropped a few messages; the reconcile picked them up (too late to copy a buy, still fine for following a sell). A free Helius key should be somewhat faster and won't 429 as much.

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
