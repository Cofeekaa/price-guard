#!/usr/bin/env node
// Minimal MCP server over stdio (JSON-RPC 2.0, newline-delimited). No dependencies.
// Add to Claude Code:  claude mcp add price-guard -- node /path/to/price-guard/src/mcp.js
import { createInterface } from 'node:readline';
import { checkSwap, toMemo } from './guard.js';

const TOOLS = [
  {
    name: 'check_swap',
    description:
      'Call BEFORE executing any Solana swap. Compares the live Jupiter quote with Coingecko market prices and checks onchain risks ' +
      '(mint/freeze authority, pool liquidity vs trade size, 1h move, holder concentration). Returns verdict ALLOW, WARN or BLOCK, ' +
      'the reasons, and a source URL for every number. Do not execute the swap when the verdict is BLOCK.',
    inputSchema: {
      type: 'object',
      properties: {
        input: { type: 'string', description: 'Token you sell: symbol (SOL, USDC, USDT, JUP, BONK, WIF) or Solana mint address' },
        output: { type: 'string', description: 'Token you buy: symbol or Solana mint address' },
        amount: { type: 'number', description: 'Amount of the input token in normal units, e.g. 1.5' },
        slippageBps: { type: 'number', description: 'Max slippage in basis points (default 50)' },
        maxGapPct: { type: 'number', description: 'Optional: block if the quote is this % worse than market (default 3)' },
      },
      required: ['input', 'output', 'amount'],
    },
  },
];

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

async function handle(req) {
  const { id, method, params } = req;
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'price-guard', version: '0.1.0' },
        instructions: 'Use check_swap before every Solana swap. Never trade on a BLOCK verdict.',
      };
    case 'tools/list':
      return { tools: TOOLS };
    case 'tools/call': {
      if (params?.name !== 'check_swap') throw Object.assign(new Error(`Unknown tool ${params?.name}`), { code: -32602 });
      const a = params.arguments || {};
      try {
        const policy = a.maxGapPct != null ? { blockGapPct: Number(a.maxGapPct) } : {};
        const r = await checkSwap({ input: a.input, output: a.output, amount: a.amount, slippageBps: a.slippageBps ?? 50, policy });
        return {
          content: [{ type: 'text', text: toMemo(r) }],
          structuredContent: r,
          isError: false,
        };
      } catch (e) {
        return { content: [{ type: 'text', text: `Price Guard could not check this swap: ${e.message}. Treat as BLOCK.` }], isError: true };
      }
    }
    case 'ping':
      return {};
    default:
      if (id === undefined) return undefined; // notification
      throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  try {
    const result = await handle(req);
    if (req.id !== undefined && result !== undefined) send({ jsonrpc: '2.0', id: req.id, result });
  } catch (e) {
    if (req.id !== undefined) send({ jsonrpc: '2.0', id: req.id, error: { code: e.code || -32603, message: e.message } });
  }
});
log('price-guard MCP server ready (stdio)');
