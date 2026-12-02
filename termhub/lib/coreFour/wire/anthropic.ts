'use strict';

// The Anthropic Messages API as the capture proxy sees it (lib/coreFour/proxy.ts): a request body's core-four
// facts (model, effort, thinking, max tokens, system prompt, tools) and the streamed reply's usage, time to
// first token and stop reason. Also Claude's list prices and context windows, which the Claude transcript
// tally (harness/claude.ts) prices replies with. Pure.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../harness/types.ts').Json;
type Usage = import('../harness/types.ts').Usage;
type Stream = import('../harness/types.ts').Stream;
type Wire = import('../harness/types.ts').Wire;

const crypto = require('crypto');

// ---- prices and windows (mirror of personal-assistant/src/build/track.ts) ----

/** USD per million tokens at API list prices; cache write 1.25x (5 min) or 2x (1 h) input, cache read 0.1x. */
const PRICES: Array<{ match: RegExp; in: number; out: number; label: string }> = [
  { match: /fable/i, in: 10, out: 50, label: 'Fable' },
  { match: /haiku/i, in: 1, out: 5, label: 'Haiku' },
  { match: /opus/i, in: 5, out: 25, label: 'Opus' },
  { match: /sonnet/i, in: 3, out: 15, label: 'Sonnet' },
];
function priceOf(model: string | null | undefined): { in: number; out: number } {
  const p = PRICES.find((x) => model && x.match.test(model));
  return p || (PRICES[3] as { in: number; out: number });
}
const WINDOWS: Array<{ match: RegExp; tokens: number }> = [
  { match: /\[1m\]|-1m\b/i, tokens: 1_000_000 },
  { match: /(fable|mythos|opus|sonnet|haiku)-5(-\d+)?(\b|$)/i, tokens: 1_000_000 },
];
/** Pure: the context window for a model id, lifted past one the session has already exceeded. */
function windowOf(model: string | null | undefined, used = 0): number {
  const w = WINDOWS.find((x) => model && x.match.test(model))?.tokens ?? 200_000;
  if (used <= w) return w;
  return used <= 1_000_000 ? 1_000_000 : Math.ceil(used / 1_000_000) * 1_000_000;
}
/** Pure: notional dollars for one reply's usage. */
function costOf(u: Usage, model: string | null | undefined): number {
  const p = priceOf(model);
  return (u.in * p.in + u.out * p.out + u.cr * p.in * 0.1 + u.cw5 * p.in * 1.25 + u.cw1 * p.in * 2) / 1e6;
}
const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Pure: an API `usage` object (a reply, a transcript line) as Usage; cache writes split 5 min / 1 h when known. */
function usageOf(u: Json): Usage {
  const cc = (u && u.cache_creation) || {};
  const w5 = n(cc.ephemeral_5m_input_tokens);
  const w1 = n(cc.ephemeral_1h_input_tokens);
  return { in: n(u?.input_tokens), out: n(u?.output_tokens), cr: n(u?.cache_read_input_tokens), cw5: w5 + w1 ? w5 : n(u?.cache_creation_input_tokens), cw1: w1 };
}

// ---- the request ----

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => (b && typeof b === 'object' && typeof (b as Json).text === 'string' ? (b as Json).text : '')).join('');
  return '';
};

/**
 * Pure: the core-four facts of one Messages API request body. `variant` = hash of system + tools: the same
 * agent sends the same pair every turn, so a session has a handful of variants, not one per request.
 */
function summarizeRequest(body: Json): Json {
  const system: string[] = typeof body.system === 'string' ? [body.system] : Array.isArray(body.system) ? body.system.map((b: Json) => textOf(b && b.text)) : [];
  const tools: Json[] = Array.isArray(body.tools) ? body.tools : [];
  const sysText = system.join('\n');
  const toolsText = JSON.stringify(tools);
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  let msgChars = 0;
  for (const m of msgs) msgChars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
  const oc = body.output_config && typeof body.output_config === 'object' ? body.output_config : {};
  return {
    model: body.model || null,
    effort: oc.effort || null,
    thinking: body.thinking ? body.thinking.type || 'on' : null,
    max_tokens: body.max_tokens || null,
    messages: msgs.length,
    variant: sha(`${sysText}\u0000${toolsText}`),
    system,
    tools,
    tool_names: tools.map((x: Json) => String(x.name || x.type || '?')),
    chars: { system: sysText.length, tools: toolsText.length, messages: msgChars },
  };
}

// ---- the reply ----

const newSse = (): Stream => ({ buf: '', model: null, usage: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, firstAt: null, stop: null, error: null });

/** Pure (mutates s): feed a chunk of a Messages SSE stream; picks out the model, usage, first-token time and stop reason. */
function feedSse(s: Stream, chunk: string, now: number): Stream {
  const lines = (s.buf + chunk).split('\n');
  s.buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    let o: Json;
    try { o = JSON.parse(line.slice(5).trim()); } catch { continue; }
    if (o.type === 'message_start' && o.message) {
      s.model = o.message.model || s.model;
      s.usage = usageOf(o.message.usage || {});
    } else if (o.type === 'content_block_delta' || o.type === 'content_block_start') {
      if (s.firstAt == null) s.firstAt = now;
    } else if (o.type === 'message_delta') {
      if (o.usage && o.usage.output_tokens != null) s.usage.out = n(o.usage.output_tokens);
      if (o.delta && o.delta.stop_reason) s.stop = o.delta.stop_reason;
    } else if (o.type === 'error') {
      s.error = String((o.error && (o.error.type || o.error.message)) || 'error');
    }
  }
  return s;
}

/** Pure (mutates s): a whole JSON reply (not streamed). */
function feedJson(s: Stream, o: Json): Stream {
  s.model = o.model || null;
  s.usage = usageOf(o.usage || {});
  s.stop = o.stop_reason || null;
  if (o.type === 'error') s.error = String(o.error?.type || 'error');
  return s;
}

const wire: Wire = {
  name: 'anthropic',
  isCall: (method, rest) => method === 'POST' && /^\/v1\/messages\/?$/.test(rest),
  summarize: summarizeRequest,
  newStream: newSse,
  feed: feedSse,
  feedJson,
  cost: costOf,
};

module.exports = { wire, summarizeRequest, newSse, feedSse, feedJson, usageOf, costOf, priceOf, windowOf };
