# 🛡️ Price Guard

**A pre-trade safety check for AI agents that trade on Solana.**
Before an agent swaps, Price Guard compares the live Jupiter quote with Coingecko's market price, reads the token's onchain state, and returns **ALLOW**, **WARN** or **BLOCK**, with a source link behind every number.

Built for the Coingecko × Superteam **Long Tail** hackathon, AI Agents track. Built from 1 December 2026.

**Live demo: https://price-guard.onrender.com** (free instance: the first load after a quiet period takes up to a minute)

![Blocked swap](docs/screenshots/block.png)

## The problem

AI trading agents execute whatever quote the router gives them. On long-tail Solana tokens that quote can be far worse than the market: thin pools, stale prices after a sharp move, tokens whose creator can still mint or freeze. An agent has no second opinion. A human would check the price on Coingecko first. Price Guard is that check, as a tool any agent can call.

## What it checks

| Check | Data | Default policy |
|---|---|---|
| Quote vs market: value you give vs value you get, at Coingecko prices | Coingecko token price, Jupiter quote | warn ≥ 1%, block ≥ 3% |
| Route price impact | Jupiter quote | warn ≥ 1%, block ≥ 3% |
| Mint authority still live on the bought token | Solana mint account | block (stablecoin issuers allowed) |
| Freeze authority still live | Solana mint account | warn |
| Deepest pool liquidity | Coingecko onchain pools | block below $50k |
| Trade size vs deepest pool | Coingecko onchain pools | warn ≥ 2%, block ≥ 10% |
| 1h price move | Coingecko onchain pools | warn ≥ 15% |
| Top-10 holder concentration | Coingecko onchain token info | warn ≥ 50% |

All thresholds are set in `.env`. Every decision is appended to `logs/decisions.jsonl` with its inputs, so you can audit what the agent did and why.

## Four ways to use it

1. **MCP tool for any AI agent** (Claude, Cursor, Codex, Solana Agent Kit with MCP): the tool `check_swap` returns the verdict, the reasons and the sources. The tool description tells the agent never to trade on BLOCK.
2. **Web app with Phantom**: check a swap, then sign it. The server refuses to build the transaction for a BLOCK verdict or a check older than 60 seconds, so the guard can't be skipped from the UI.
3. **CLI** for scripts and bots: exit code 2 on BLOCK.
4. **Autonomous agent** (`src/agent.js`): runs a trading plan on its own (DCA, rebalancing), checks every trade with the guard, holds anything that is not ALLOW, signs and sends allowed trades with its own wallet, logs every decision and posts holds to Telegram.

## Setup

Requires Node.js 20 or newer. No npm packages needed.

```bash
git clone <this repo> && cd price-guard
cp .env.example .env        # add your Coingecko API key (optional but recommended)
```

CLI:
```bash
node src/cli.js SOL BONK 2          # sell 2 SOL for BONK
node src/cli.js USDC WIF 3000000    # a trade far too big for the pools: BLOCK
node src/cli.js SOL <any mint> 1 --json
```

Web app with Phantom:
```bash
node web/server.js                  # open http://localhost:8787
```

MCP server for Claude Code:
```bash
claude mcp add price-guard -- node /full/path/to/price-guard/src/mcp.js
```
Then ask the agent: "Swap 1 SOL to BONK, but check it with price-guard first."

Autonomous agent:
```bash
cp plan.example.json plan.json      # your planned trades, cap per trade, policy
node src/agent.js plan.json --once  # dry run: shows what it would execute and what it holds
WALLET_KEYPAIR_PATH=./agent-keypair.json node src/agent.js plan.json --execute
```
Example dry run (3 Dec 2026, live data):
```
5 USDC → SOL: ALLOW, would execute
5 USDC → JUP: WARN, held (Top-10 holder concentration: 64.64%)
0.05 SOL → WIF: ALLOW, would execute
500000 USDC → BONK: BLOCK, skipped (trade $499662.5 is above the plan cap $25)
```
The agent signs transactions with Node's built-in ed25519, so there are still no dependencies. Use a separate wallet with small funds; keypair files are git-ignored. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` to get holds and executions in Telegram.

Without an API key the guard uses Coingecko's public price endpoint and onchain reads; liquidity, 1h move and holder checks are marked as skipped. With a key (`COINGECKO_API_PLAN=pro` for the hackathon Analyst key, `demo` for a free Demo key) all checks run.

## How Coingecko API is used

- `/simple/token_price/solana`: Coingecko's aggregated market price for listed tokens, used to value what you give and what you get.
- `/onchain/simple/networks/solana/token_price/{address}`: onchain DEX price for long-tail tokens that are not listed.
- `/onchain/search/pools`: token search in the web app, ranked by pool liquidity.
- `/search` and `/coins/{id}` (without a key): token search in the web app, keeping coins that have a Solana contract.
- `/onchain/networks/solana/tokens/{address}/pools`: deepest pool liquidity, 24h volume and 1h price change of the token being bought.
- `/onchain/networks/solana/tokens/{address}/info`: holder count, top-10 holder share, GT score.

Each check carries the exact Coingecko request URL (without the key) that produced its numbers. Data is shown with "Data by Coingecko API" attribution.

## How Solana is used

- Reads each token's SPL mint account from Solana RPC: decimals, mint authority and freeze authority.
- Gets swap quotes and routes from Jupiter, Solana's swap aggregator.
- The web app connects a Phantom wallet and signs the guarded Jupiter swap transaction on Solana mainnet.

## Project layout

```
src/config.js      settings and policy from .env
src/coingecko.js   Coingecko client (each result carries its source URL)
src/solana.js      Solana RPC mint reads, Jupiter quotes
src/guard.js       checks, verdict, decision log, memo
src/cli.js         command line
src/mcp.js         MCP server (stdio, no dependencies)
src/agent.js       autonomous agent: plan, guard, sign, send, notify
web/               demo server and page with Phantom
```

## Disclaimer

Price Guard reduces obvious risks. It is not financial advice and can't catch every scam.

Data by [Coingecko API](https://www.coingecko.com/en/api).
