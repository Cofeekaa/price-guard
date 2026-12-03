// Loads settings from environment variables (and an optional .env file).
// No dependencies: Node 20+ only.
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = join(root, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  root,
  cgKey: process.env.COINGECKO_API_KEY || '',
  // "pro" for Analyst/Lite/paid keys (pro-api.coingecko.com), "demo" for free Demo keys.
  cgPlan: (process.env.COINGECKO_API_PLAN || 'pro').toLowerCase(),
  solanaRpc: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  jupiterBase: process.env.JUPITER_API_URL || 'https://lite-api.jup.ag/swap/v1',
  port: num(process.env.PORT, 8787),
  policy: {
    // Gap between the quoted fill and Coingecko's market value of the same trade.
    warnGapPct: num(process.env.WARN_GAP_PCT, 1.0),
    blockGapPct: num(process.env.BLOCK_GAP_PCT, 3.0),
    // Trade size as % of the deepest pool's liquidity (for the token being bought).
    warnPoolSharePct: num(process.env.WARN_POOL_SHARE_PCT, 2),
    blockPoolSharePct: num(process.env.BLOCK_POOL_SHARE_PCT, 10),
    minLiquidityUsd: num(process.env.MIN_LIQUIDITY_USD, 50000),
    // 1-hour price move of the bought token.
    warnMove1hPct: num(process.env.WARN_MOVE_1H_PCT, 15),
    // Share of supply held by top 10 holders.
    warnTop10Pct: num(process.env.WARN_TOP10_PCT, 50),
    blockOnMintAuthority: (process.env.BLOCK_ON_MINT_AUTHORITY || 'true') === 'true',
  },
};
