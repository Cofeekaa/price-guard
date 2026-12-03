// Demo web app: check a swap, then (only if not BLOCK) build the Jupiter
// transaction for the user's Phantom wallet to sign. No dependencies.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { checkSwap } from '../src/guard.js';
import { searchTokens } from '../src/coingecko.js';
import { allow } from './ratelimit.js';

const here = dirname(fileURLToPath(import.meta.url));
const checks = new Map(); // checkId -> { result, t }
const CHECK_TTL_MS = 60_000;

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((ok, bad) => {
  let b = '';
  req.on('data', (c) => { b += c; if (b.length > 1e5) { req.destroy(); bad(new Error('Request body too large')); } });
  req.on('error', bad);
  req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { bad(e); } });
});

const server = createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/api/') && !allow(req, req.url.startsWith('/api/search') ? 60 : 20)) return json(res, 429, { error: 'Too many requests, wait a minute.' });
    if (req.url === '/healthz') return json(res, 200, { ok: true });
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(here, 'index.html')));
    }
    if (req.method === 'GET' && req.url.startsWith('/api/search')) {
      const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
      if (q.length < 2 || q.length > 64) return json(res, 200, { tokens: [] });
      return json(res, 200, { tokens: await searchTokens(q) });
    }
    if (req.method === 'POST' && req.url === '/api/check') {
      const b = await readBody(req);
      const result = await checkSwap({
        input: b.input, output: b.output, amount: b.amount,
        slippageBps: Number(b.slippageBps) || 50,
      });
      const checkId = randomUUID();
      for (const [id, c] of checks) if (Date.now() - c.t > CHECK_TTL_MS) checks.delete(id);
      checks.set(checkId, { result, t: Date.now() });
      return json(res, 200, { checkId, ...result });
    }
    if (req.method === 'POST' && req.url === '/api/swap') {
      // The guard is enforced server-side: no transaction is built for a BLOCK
      // verdict, or for a check older than 60 seconds.
      const b = await readBody(req);
      const c = checks.get(b.checkId);
      if (!c || Date.now() - c.t > CHECK_TTL_MS) return json(res, 409, { error: 'Check expired. Run the check again.' });
      if (c.result.verdict === 'BLOCK') return json(res, 403, { error: 'Price Guard blocked this swap.' });
      if (c.result.verdict === 'WARN' && !b.acceptWarnings) return json(res, 403, { error: 'Accept the warnings first.' });
      const r = await fetch(`${config.jupiterBase}/swap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          quoteResponse: c.result.quoteResponse,
          userPublicKey: b.userPublicKey,
          dynamicComputeUnitLimit: true,
          dynamicSlippage: false,
        }),
      });
      const j = await r.json();
      if (!r.ok || !j.swapTransaction) return json(res, 502, { error: j.error || 'Jupiter could not build the transaction.' });
      checks.delete(b.checkId);
      return json(res, 200, { swapTransaction: j.swapTransaction });
    }
    if (req.method === 'POST' && req.url === '/api/rpc') {
      // Pass-through for sending the signed transaction (keeps RPC URL server-side).
      const b = await readBody(req);
      if (!['sendTransaction', 'getLatestBlockhash', 'getSignatureStatuses'].includes(b.method)) return json(res, 400, { error: 'method not allowed' });
      const r = await fetch(config.solanaRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return json(res, r.status, await r.json());
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: e.message, source: e.source });
  }
});

server.listen(config.port, () => console.log(`Price Guard demo: http://localhost:${config.port}`));
