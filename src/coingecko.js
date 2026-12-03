// Thin Coingecko API client. Every call returns { data, source } where
// `source` is the request URL WITHOUT the API key, so each number in a
// verdict can be traced back to the exact Coingecko request behind it.
import { config } from './config.js';

const hasKey = () => Boolean(config.cgKey);
const base = () =>
  hasKey() && config.cgPlan === 'pro'
    ? 'https://pro-api.coingecko.com/api/v3'
    : 'https://api.coingecko.com/api/v3';
const headers = () => {
  if (!hasKey()) return {};
  return config.cgPlan === 'pro'
    ? { 'x-cg-pro-api-key': config.cgKey }
    : { 'x-cg-demo-api-key': config.cgKey };
};

const cache = new Map();
const TTL_MS = 20_000;

export async function cg(path, { ttl = TTL_MS } = {}) {
  const url = base() + path;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(url, { headers: { accept: 'application/json', ...headers() } });
    if (res.status !== 429) break;
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = data?.status?.error_message || data?.error || text.slice(0, 200);
    const err = new Error(`Coingecko ${res.status}: ${msg}`);
    err.status = res.status;
    err.source = url;
    throw err;
  }
  const v = { data, source: url };
  cache.set(url, { t: Date.now(), v });
  return v;
}

export const keyMode = () => (hasKey() ? config.cgPlan : 'keyless');

/** USD price of one Solana token (by mint address). */
export async function tokenPriceUsd(mint) {
  if (hasKey()) {
    const r = await cg(`/onchain/simple/networks/solana/token_price/${mint}`);
    const p = r.data?.data?.attributes?.token_prices?.[mint];
    if (p != null) return { value: Number(p), source: r.source, kind: 'onchain token price' };
  }
  // Keyless / fallback: aggregated price for listed coins.
  const r = await cg(`/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd`);
  const p = r.data?.[mint.toLowerCase()]?.usd ?? r.data?.[mint]?.usd;
  if (p == null) throw Object.assign(new Error(`No Coingecko price for ${mint}`), { source: r.source });
  return { value: Number(p), source: r.source, kind: 'aggregated token price' };
}

/** Top pools for a token, deepest first. Needs an API key (onchain endpoints). */
export async function topPools(mint) {
  const r = await cg(`/onchain/networks/solana/tokens/${mint}/pools?page=1`);
  const pools = (r.data?.data || []).map((p) => {
    const a = p.attributes || {};
    return {
      address: a.address,
      name: a.name,
      dex: p.relationships?.dex?.data?.id,
      liquidityUsd: Number(a.reserve_in_usd || 0),
      volume24hUsd: Number(a.volume_usd?.h24 || 0),
      change1hPct: a.price_change_percentage?.h1 != null ? Number(a.price_change_percentage.h1) : null,
      change24hPct: a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null,
      createdAt: a.pool_created_at,
    };
  });
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  return { value: pools, source: r.source };
}

/** Token info: name, symbol, GT score, holder concentration, authorities. Needs an API key. */
export async function tokenInfo(mint) {
  const r = await cg(`/onchain/networks/solana/tokens/${mint}/info`, { ttl: 300_000 });
  const a = r.data?.data?.attributes || {};
  const dist = a.holders?.distribution_percentage || {};
  return {
    value: {
      name: a.name,
      symbol: a.symbol,
      gtScore: a.gt_score != null ? Number(a.gt_score) : null,
      holders: a.holders?.count ?? null,
      top10Pct: dist.top_10 != null ? Number(dist.top_10) : null,
      mintAuthority: a.mint_authority ?? null,
      freezeAuthority: a.freeze_authority ?? null,
      categories: a.categories || [],
    },
    source: r.source,
  };
}
