#!/usr/bin/env node
// Usage: node src/cli.js <input> <output> <amount> [--json] [--slippage 50]
// Example: node src/cli.js SOL BONK 2
import { checkSwap, toMemo } from './guard.js';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const pos = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] === '--slippage'));
const si = args.indexOf('--slippage');
const slippageBps = si >= 0 ? Number(args[si + 1]) : 50;

if (pos.length < 3) {
  console.error('Usage: node src/cli.js <input token> <output token> <amount> [--json] [--slippage 50]');
  console.error('Tokens: SOL, USDC, USDT, JUP, BONK, WIF or any Solana mint address.');
  process.exit(1);
}

try {
  const r = await checkSwap({ input: pos[0], output: pos[1], amount: pos[2], slippageBps });
  console.log(flags.has('--json') ? JSON.stringify(r, null, 2) : toMemo(r));
  process.exit(r.verdict === 'BLOCK' ? 2 : 0);
} catch (e) {
  console.error('Error:', e.message, e.source ? `(${e.source})` : '');
  process.exit(1);
}
