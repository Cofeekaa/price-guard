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

/**
 * USD price of one Solana token (by mint address).
 * Listed coins: Coingecko's aggregated price across all markets (fresh, hard to move).
 * Long-tail tokens that are not listed: Coingecko onchain DEX price.
 * (The onchain price of wrapped SOL can lag the market, so the aggregated price comes first.)
 */
const STALE_PRICE_S = 3600;

export async function tokenPriceUsd(mint) {
  const simplePath = `/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_last_updated_at=true`;
  let source = base() + simplePath;
  let stale = null;
  try {
    const r = await cg(simplePath);
    const row = r.data?.[mint] ?? r.data?.[mint.toLowerCase()];
    if (row?.usd != null) {
      const p = { value: Number(row.usd), source: r.source, kind: 'aggregated price', updatedAt: row.last_updated_at };
      // A listed coin whose aggregated price has not moved for an hour is dead or delisted
      // on most venues: prefer the live onchain price when a key allows it.
      const fresh = !row.last_updated_at || Date.now() / 1000 - row.last_updated_at < STALE_PRICE_S;
      if (fresh || !hasKey()) return p;
      stale = p;
    }
  } catch (e) {
    if (!hasKey()) throw e;
  }
  if (hasKey()) {
    const r = await cg(`/onchain/simple/networks/solana/token_price/${mint}`);
    source = r.source;
    const p = r.data?.data?.attributes?.token_prices?.[mint];
    if (p != null) return { value: Number(p), source: r.source, kind: 'onchain DEX price' };
  }
  if (stale) return stale;
  throw Object.assign(new Error(`No Coingecko price for ${mint}`), { source });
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

/**
 * Token search for the picker. With a key: Coingecko onchain pool search on Solana,
 * tokens ranked by the liquidity of their pools. Without a key: Coingecko coin search,
 * keeping coins that have a Solana contract.
 */
export async function searchTokens(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  if (hasKey()) {
    const r = await cg(`/onchain/search/pools?query=${encodeURIComponent(q)}&network=solana&include=base_token,quote_token&page=1`, { ttl: 60_000 });
    const tokens = new Map();
    for (const t of r.data?.included || []) {
      if (t.type !== 'token') continue;
      const a = t.attributes || {};
      tokens.set(t.id, { mint: a.address, symbol: a.symbol, name: a.name, image: a.image_url && a.image_url !== 'missing.png' ? a.image_url : null, decimals: a.decimals, liquidityUsd: 0, coingeckoId: a.coingecko_coin_id || null });
    }
    for (const p of r.data?.data || []) {
      const liq = Number(p.attributes?.reserve_in_usd || 0);
      for (const side of ['base_token', 'quote_token']) {
        const id = p.relationships?.[side]?.data?.id;
        if (tokens.has(id)) tokens.get(id).liquidityUsd += liq;
      }
    }
    const ql = q.toLowerCase();
    return [...tokens.values()]
      .filter((t) => t.mint)
      .map((t) => ({ ...t, match: (t.symbol || '').toLowerCase() === ql ? 2 : (t.symbol || '').toLowerCase().startsWith(ql) || (t.name || '').toLowerCase().includes(ql) ? 1 : 0 }))
      .filter((t, _i, all) => t.match > 0 || !all.some((x) => x.match > 0))
      .sort((a, b) => b.match - a.match || b.liquidityUsd - a.liquidityUsd)
      .slice(0, 12)
      .map(({ match, ...t }) => ({ ...t, source: r.source }));
  }
  // The public API allows only a few calls a minute, shared with the price checks:
  // look up at most 4 coins, and stop at the first error (usually a 429).
  const r = await cg(`/search?query=${encodeURIComponent(q)}`, { ttl: 60_000 });
  const coins = (r.data?.coins || []).slice(0, 4);
  const out = [];
  for (const c of coins) {
    try {
      const d = await cg(`/coins/${encodeURIComponent(c.id)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false`, { ttl: 3_600_000 });
      const mint = d.data?.platforms?.solana;
      if (mint) out.push({ mint, symbol: c.symbol, name: c.name, image: c.thumb, liquidityUsd: null, coingeckoId: c.id, source: d.source });
    } catch { break; }
  }
  return out;
}
