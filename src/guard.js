// Price Guard core: decide ALLOW / WARN / BLOCK for a Solana swap
// by checking a Jupiter quote against Coingecko market data and onchain state.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import * as cgApi from './coingecko.js';
import { mintAccount, jupiterQuote, resolveToken, KNOWN } from './solana.js';

// Issuer-controlled stablecoins legitimately keep mint/freeze authority.
const TRUSTED_AUTHORITY = new Set([KNOWN.USDC.mint, KNOWN.USDT.mint]);
// Wrapped SOL is held mostly by programs and pools: holder concentration says nothing about risk.
const SKIP_CONCENTRATION = new Set([KNOWN.SOL.mint, KNOWN.USDC.mint, KNOWN.USDT.mint]);

const SYMBOL_BY_MINT = Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [v.mint, k]));
const round = (x, d = 4) => (x == null || !Number.isFinite(x) ? x : Number(x.toFixed(d)));

function toRaw(amountUi, decimals) {
  const [i, f = ''] = String(amountUi).split('.');
  const frac = (f + '0'.repeat(decimals)).slice(0, decimals);
  return (BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt(frac || '0')).toString();
}
const fromRaw = (raw, decimals) => Number(raw) / 10 ** decimals;

function check(list, c) {
  list.push(c);
  return c;
}

/**
 * @param {object} p
 * @param {string} p.input  token symbol (SOL, USDC, ...) or mint address you sell
 * @param {string} p.output token symbol or mint address you buy
 * @param {number|string} p.amount amount of input token, in normal units (e.g. 1.5 SOL)
 * @param {number} [p.slippageBps]
 * @param {object} [p.policy] overrides for config.policy
 */
export async function checkSwap({ input, output, amount, slippageBps = 50, policy = {} }) {
  const pol = { ...config.policy, ...policy };
  const inMint = resolveToken(input);
  const outMint = resolveToken(output);
  const started = new Date().toISOString();
  const checks = [];
  const errors = [];

  const [inAcc, outAcc] = await Promise.all([mintAccount(inMint), mintAccount(outMint)]);
  const amountRaw = toRaw(amount, inAcc.value.decimals);

  const quote = await jupiterQuote(inMint, outMint, amountRaw, slippageBps);
  const outUi = fromRaw(quote.value.outAmountRaw, outAcc.value.decimals);

  // Prices one after another: the keyless API is rate limited.
  const pIn = await cgApi.tokenPriceUsd(inMint);
  const pOut = await cgApi.tokenPriceUsd(outMint);

  const inUsd = Number(amount) * pIn.value;
  const outUsd = outUi * pOut.value;
  const gapPct = ((inUsd - outUsd) / inUsd) * 100;
  const impliedOutPrice = inUsd / outUi;

  // 1. Quote vs market
  check(checks, {
    id: 'quote_vs_market',
    title: 'Quote vs Coingecko market price',
    // A missing or zero price gives NaN/Infinity: never let that pass as a small gap.
    status: !Number.isFinite(gapPct) || gapPct >= pol.blockGapPct ? 'block' : gapPct >= pol.warnGapPct ? 'warn' : 'pass',
    value: round(gapPct, 3),
    unit: '%',
    threshold: `warn ≥ ${pol.warnGapPct}%, block ≥ ${pol.blockGapPct}%`,
    detail: `You give $${round(inUsd, 2)} and receive $${round(outUsd, 2)} at Coingecko prices. ` +
      `Quote implies $${round(impliedOutPrice, 8)} per output token vs Coingecko $${round(pOut.value, 8)}.`,
    sources: [pIn.source, pOut.source, quote.source],
  });

  // 2. Jupiter's own price impact (informational, from the route)
  check(checks, {
    id: 'route_price_impact',
    title: 'Route price impact (Jupiter)',
    status: quote.value.priceImpactPct >= pol.blockGapPct ? 'block' : quote.value.priceImpactPct >= pol.warnGapPct ? 'warn' : 'pass',
    value: round(quote.value.priceImpactPct, 4),
    unit: '%',
    threshold: `warn ≥ ${pol.warnGapPct}%, block ≥ ${pol.blockGapPct}%`,
    detail: `Route: ${quote.value.route.join(' → ') || 'n/a'}`,
    sources: [quote.source],
  });

  // 3. Onchain mint / freeze authority of the token being bought
  const trusted = TRUSTED_AUTHORITY.has(outMint);
  const ma = outAcc.value.mintAuthority;
  const fa = outAcc.value.freezeAuthority;
  check(checks, {
    id: 'mint_authority',
    title: 'Mint authority of bought token (onchain)',
    status: !ma || trusted ? 'pass' : pol.blockOnMintAuthority ? 'block' : 'warn',
    value: ma ? 'live' : 'revoked',
    detail: ma
      ? `Mint authority ${ma} can still create new tokens${trusted ? ' (known stablecoin issuer, allowed)' : ''}.`
      : 'No one can mint more of this token.',
    sources: [outAcc.source],
  });
  check(checks, {
    id: 'freeze_authority',
    title: 'Freeze authority of bought token (onchain)',
    status: !fa || trusted ? 'pass' : 'warn',
    value: fa ? 'live' : 'revoked',
    detail: fa
      ? `Freeze authority ${fa} can freeze holders' tokens${trusted ? ' (known stablecoin issuer, allowed)' : ''}.`
      : 'No one can freeze holders\' tokens.',
    sources: [outAcc.source],
  });

  // 4–6. Liquidity, recent move, holder concentration: onchain endpoints, need a key.
  let pools = null;
  let info = null;
  if (cgApi.keyMode() !== 'keyless') {
    try { pools = await cgApi.topPools(outMint); } catch (e) { errors.push(e.message); }
    try { info = await cgApi.tokenInfo(outMint); } catch (e) { errors.push(e.message); }
  }

  if (pools?.value?.length) {
    const deep = pools.value[0];
    const share = (inUsd / deep.liquidityUsd) * 100;
    check(checks, {
      id: 'pool_liquidity',
      title: 'Deepest pool liquidity',
      status: deep.liquidityUsd < pol.minLiquidityUsd ? 'block' : 'pass',
      value: round(deep.liquidityUsd, 0),
      unit: 'USD',
      threshold: `min $${pol.minLiquidityUsd}`,
      detail: `${deep.name} on ${deep.dex}, 24h volume $${round(deep.volume24hUsd, 0)}.`,
      sources: [pools.source],
    });
    check(checks, {
      id: 'trade_vs_liquidity',
      title: 'Trade size vs deepest pool',
      status: share >= pol.blockPoolSharePct ? 'block' : share >= pol.warnPoolSharePct ? 'warn' : 'pass',
      value: round(share, 3),
      unit: '%',
      threshold: `warn ≥ ${pol.warnPoolSharePct}%, block ≥ ${pol.blockPoolSharePct}%`,
      detail: `Trade $${round(inUsd, 2)} vs pool liquidity $${round(deep.liquidityUsd, 0)}.`,
      sources: [pools.source],
    });
    if (deep.change1hPct != null) {
      check(checks, {
        id: 'move_1h',
        title: '1h price move (deepest pool)',
        status: Math.abs(deep.change1hPct) >= pol.warnMove1hPct ? 'warn' : 'pass',
        value: round(deep.change1hPct, 2),
        unit: '%',
        threshold: `warn if |move| ≥ ${pol.warnMove1hPct}%`,
        detail: 'Sharp moves make quotes stale and invite sandwiching.',
        sources: [pools.source],
      });
    }
  } else {
    check(checks, {
      id: 'pool_liquidity',
      title: 'Pool liquidity, 1h move',
      status: 'skip',
      detail: cgApi.keyMode() === 'keyless' ? 'Needs a Coingecko API key (onchain pools endpoint).' : 'No pool data returned.',
      sources: pools ? [pools.source] : [],
    });
  }

  if (info?.value) {
    const v = info.value;
    if (v.top10Pct != null) {
      check(checks, {
        id: 'holder_concentration',
        title: 'Top-10 holder concentration',
        status: v.top10Pct >= pol.warnTop10Pct && !SKIP_CONCENTRATION.has(outMint) ? 'warn' : 'pass',
        value: round(v.top10Pct, 2),
        unit: '%',
        threshold: `warn ≥ ${pol.warnTop10Pct}%`,
        detail: `${v.holders ?? '?'} holders. GT score ${v.gtScore != null ? Math.round(v.gtScore) : "n/a"}.`,
        sources: [info.source],
      });
    }
  } else {
    check(checks, {
      id: 'holder_concentration',
      title: 'Top-10 holder concentration',
      status: 'skip',
      detail: cgApi.keyMode() === 'keyless' ? 'Needs a Coingecko API key (onchain token info endpoint).' : 'No token info returned.',
      sources: info ? [info.source] : [],
    });
  }

  const verdict = checks.some((c) => c.status === 'block') ? 'BLOCK'
    : checks.some((c) => c.status === 'warn') ? 'WARN' : 'ALLOW';

  const result = {
    verdict,
    reasons: checks.filter((c) => c.status === 'block' || c.status === 'warn').map((c) => `${c.title}: ${c.value ?? ''}${c.unit ?? ''}`.trim()),
    trade: {
      input: { symbol: SYMBOL_BY_MINT[inMint] || String(input), mint: inMint, amount: Number(amount), usd: round(inUsd, 2), priceUsd: pIn.value },
      output: { symbol: info?.value?.symbol || SYMBOL_BY_MINT[outMint] || String(output), mint: outMint, amount: outUi, usd: round(outUsd, 2), priceUsd: pOut.value },
      slippageBps,
      minOut: fromRaw(quote.value.minOutRaw, outAcc.value.decimals),
      route: quote.value.route,
    },
    checks,
    policy: pol,
    coingeckoMode: cgApi.keyMode(),
    errors,
    checkedAt: started,
    attribution: 'Data by Coingecko API',
  };
  // Raw Jupiter quote, needed to build the swap transaction. Not logged.
  Object.defineProperty(result, 'quoteResponse', { value: quote.value.raw, enumerable: false });

  try {
    mkdirSync(join(config.root, 'logs'), { recursive: true });
    const { checks: _c, ...slim } = result;
    appendFileSync(join(config.root, 'logs', 'decisions.jsonl'),
      JSON.stringify({ ...slim, checks: checks.map(({ id, status, value }) => ({ id, status, value })) }) + '\n');
  } catch { /* logging is best effort */ }

  return result;
}

/** Short human-readable memo; every figure lists its source. */
export function toMemo(r) {
  const icon = { pass: '✅', warn: '⚠️', block: '⛔', skip: '➖' };
  const t = r.trade;
  const lines = [
    `## Price Guard: ${r.verdict}`,
    `Swap ${t.input.amount} ${t.input.symbol} (~$${t.input.usd}) → ${round(t.output.amount, 6)} ${t.output.symbol} (~$${t.output.usd}) via ${t.route.join(' → ')}`,
    '',
    ...r.checks.map((c) => {
      const v = c.value !== undefined ? `: **${c.value}${c.unit ? ' ' + c.unit : ''}**` : '';
      const th = c.threshold ? ` _(${c.threshold})_` : '';
      const src = (c.sources || []).map((s, i) => `[${i + 1}](${s})`).join(' ');
      return `- ${icon[c.status]} ${c.title}${v}${th}. ${c.detail || ''} ${src ? 'Sources: ' + src : ''}`.trim();
    }),
    '',
    `Checked ${r.checkedAt}. ${r.attribution}.`,
  ];
  return lines.join('\n');
}
