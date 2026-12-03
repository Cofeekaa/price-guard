#!/usr/bin/env node
// Autonomous mode: an agent that runs a trading plan on its own and only lets
// guarded trades through.
//
//   node src/agent.js plan.json            dry run: check every trade, log decisions
//   node src/agent.js plan.json --execute  sign and send ALLOW trades with a local keypair
//
// plan.json example: see plan.example.json
// Execution needs WALLET_KEYPAIR_PATH (a Solana keypair JSON file, 64 numbers).
// Use a fresh wallet with small funds. Never commit the keypair.
import { readFileSync } from 'node:fs';
import { createPrivateKey, createPublicKey, sign as edSign } from 'node:crypto';
import { checkSwap, toMemo } from './guard.js';
import { config } from './config.js';

const args = process.argv.slice(2);
const planPath = args.find((a) => !a.startsWith('--'));
const EXECUTE = args.includes('--execute');
const ONCE = args.includes('--once');
if (!planPath) {
  console.error('Usage: node src/agent.js <plan.json> [--execute] [--once]');
  process.exit(1);
}

const plan = JSON.parse(readFileSync(planPath, 'utf8'));
// Plan numbers must be finite and non-negative: a typo must never disable the cap.
function planNum(v, d, name) {
  if (v === undefined || v === null || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Plan: ${name} must be a non-negative number, got ${JSON.stringify(v)}`);
  return n;
}
if (!Array.isArray(plan.trades)) throw new Error('Plan: "trades" must be an array.');
const intervalSec = planNum(plan.intervalSec, 300, 'intervalSec');
const maxUsdPerTrade = planNum(plan.maxUsdPerTrade, 50, 'maxUsdPerTrade');
for (const t of plan.trades) planNum(t.everySec, intervalSec, 'everySec');
const allowWarn = Boolean(plan.allowWarn);
const lastRun = new Map();

// ---- Solana signing without dependencies -------------------------------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = '1' + s; else break; }
  return s;
}
function loadKeypair() {
  const p = process.env.WALLET_KEYPAIR_PATH;
  if (!p) throw new Error('Set WALLET_KEYPAIR_PATH to a Solana keypair JSON file to use --execute.');
  const raw = Uint8Array.from(JSON.parse(readFileSync(p, 'utf8')));
  if (raw.length !== 64) throw new Error('Keypair file must contain 64 numbers.');
  const seed = raw.slice(0, 32);
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]);
  const key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  const derived = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (!derived.equals(Buffer.from(raw.slice(32)))) throw new Error('Keypair file is inconsistent: public key does not match the secret key.');
  return { key, pubkey: b58encode(raw.slice(32)) };
}
function readCompactU16(buf, off) {
  let len = 0, size = 0;
  for (;;) {
    const b = buf[off + size];
    len |= (b & 0x7f) << (7 * size);
    size++;
    if ((b & 0x80) === 0) break;
  }
  return { len, size };
}
/** Signs a serialized versioned transaction in the fee-payer slot (first signature). */
function signTx(b64, key) {
  const buf = Buffer.from(b64, 'base64');
  const { len, size } = readCompactU16(buf, 0);
  if (len < 1) throw new Error('Transaction has no signature slots');
  const msgStart = size + len * 64;
  const sig = edSign(null, buf.subarray(msgStart), key);
  sig.copy(buf, size);
  return { tx: buf.toString('base64'), signature: b58encode(sig) };
}
async function rpc(method, params) {
  const r = await fetch(config.solanaRpc, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** Polls the signature until confirmed/finalized; null if it did not land within ~60s. */
async function waitForConfirmation(signature, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const res = await rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
    const st = res?.value?.[0];
    if (st && (st.err || st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return st;
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  return null;
}

// ---- Notifications -------------------------------------------------------
async function notify(text) {
  const { TELEGRAM_BOT_TOKEN: tok, TELEGRAM_CHAT_ID: chat } = process.env;
  if (!tok || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
    });
  } catch (e) { console.error('Telegram:', e.message); }
}

// ---- Main loop -----------------------------------------------------------
const wallet = EXECUTE ? loadKeypair() : null;
console.log(`Price Guard agent: ${plan.trades.length} planned trades, every ${intervalSec}s, ${EXECUTE ? 'EXECUTING from ' + wallet.pubkey : 'dry run'}.`);

async function runTrade(t) {
  const r = await checkSwap({ input: t.input, output: t.output, amount: t.amount, slippageBps: t.slippageBps ?? 50, policy: plan.policy || {} });
  let action = 'skipped';
  let note = '';
  const usd = r.trade.input.usd;
  if (!Number.isFinite(usd) || usd <= 0) {
    action = 'held';
    note = `trade USD value is unknown (${usd}), cannot apply the plan cap`;
  } else if (usd > maxUsdPerTrade) {
    action = 'skipped';
    note = `trade $${usd} is above the plan cap $${maxUsdPerTrade}`;
  } else if (r.errors?.length) {
    action = 'held';
    note = `guard data incomplete: ${r.errors.join('; ')}`;
  } else if (r.verdict === 'BLOCK' || (r.verdict === 'WARN' && !allowWarn)) {
    action = 'held';
    note = r.reasons.join('; ');
  } else if (!EXECUTE) {
    action = 'would execute';
  } else {
    const res = await fetch(`${config.jupiterBase}/swap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quoteResponse: r.quoteResponse, userPublicKey: wallet.pubkey, dynamicComputeUnitLimit: true }),
    });
    const j = await res.json();
    if (!j.swapTransaction) throw new Error(`Jupiter swap build failed: ${j.error || res.status}`);
    const signed = signTx(j.swapTransaction, wallet.key);
    await rpc('sendTransaction', [signed.tx, { encoding: 'base64', skipPreflight: false, maxRetries: 3 }]);
    note = `https://solscan.io/tx/${signed.signature}`;
    const status = await waitForConfirmation(signed.signature);
    if (!status) action = 'sent, not confirmed';
    else if (status.err) { action = 'failed onchain'; note += ` (${JSON.stringify(status.err)})`; }
    else action = 'executed';
  }
  const line = `[${new Date().toISOString()}] ${t.amount} ${t.input} → ${t.output}: ${r.verdict}, ${action}${note ? ' (' + note + ')' : ''}`;
  console.log(line);
  if (r.verdict !== 'ALLOW' || action !== 'would execute') await notify(`${line}\n\n${toMemo(r).replace(/\]\([^)]*\)/g, ']')}`);
}

async function tick() {
  const now = Date.now();
  for (const t of plan.trades) {
    const key = JSON.stringify(t);
    const every = Number(t.everySec || intervalSec) * 1000;
    if (lastRun.has(key) && now - lastRun.get(key) < every) continue;
    lastRun.set(key, now);
    try { await runTrade(t); } catch (e) {
      const line = `[${new Date().toISOString()}] ${t.amount} ${t.input} → ${t.output}: error (${e.message})`;
      console.error(line);
      await notify(line);
    }
  }
}

await tick();
if (!ONCE) setInterval(tick, 15_000);
