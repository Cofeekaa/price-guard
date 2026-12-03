// Solana onchain reads: token mint account (decimals, mint/freeze authority)
// and Jupiter swap quotes.
import { config } from './config.js';

export const KNOWN = {
  SOL: { mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  JUP: { mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
  BONK: { mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  WIF: { mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
};

export function resolveToken(t) {
  const k = String(t).trim();
  return KNOWN[k.toUpperCase()]?.mint || k;
}

async function rpc(method, params) {
  const res = await fetch(config.solanaRpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(`Solana RPC: ${j.error.message}`);
  return j.result;
}

/** Reads the SPL mint account directly from Solana. */
export async function mintAccount(mint) {
  const r = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
  const info = r?.value?.data?.parsed?.info;
  if (!info) throw new Error(`Not an SPL token mint: ${mint}`);
  return {
    value: {
      decimals: info.decimals,
      mintAuthority: info.mintAuthority,
      freezeAuthority: info.freezeAuthority,
      supply: info.supply,
      program: r.value.owner,
    },
    source: `https://explorer.solana.com/address/${mint}`,
    slot: r.context.slot,
  };
}

/** Jupiter quote for an exact-in swap. amountRaw is in base units. */
export async function jupiterQuote(inputMint, outputMint, amountRaw, slippageBps = 50) {
  const url = `${config.jupiterBase}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${slippageBps}`;
  const res = await fetch(url);
  const q = await res.json();
  if (!res.ok || q.error) throw Object.assign(new Error(`Jupiter: ${q.error || res.status}`), { source: url });
  return {
    value: {
      outAmountRaw: q.outAmount,
      minOutRaw: q.otherAmountThreshold,
      priceImpactPct: Number(q.priceImpactPct || 0) * 100,
      route: (q.routePlan || []).map((r) => r.swapInfo?.label).filter(Boolean),
      raw: q,
    },
    source: url,
  };
}
