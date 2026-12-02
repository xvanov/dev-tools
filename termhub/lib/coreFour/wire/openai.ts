'use strict';

// The OpenAI Chat Completions API as OpenRouter speaks it, for the capture proxy (lib/coreFour/proxy.ts; the
// `openrouter` upstream, which opencode's OpenRouter provider is pointed at): a request body's core-four facts
// in the shape wire/summary.ts gives every wire, and the streamed reply's usage (prompt, completion, cached and
// reasoning tokens, and OpenRouter's own `usage.cost` when it sends one), time to first token and stop reason.
// Pure.
//
//   request  model; effort = reasoning.effort or reasoning_effort; max_tokens or max_completion_tokens; the
//            system prompt = the system (and developer) role messages, in order; tools = the function tools
//            as {name, description, input_schema}; messages = the others.
//   reply    SSE `data: {…}` chunks (OpenRouter also sends `: OPENROUTER PROCESSING` comments) and `data:
//            [DONE]`; usage rides the last chunk. Prompt tokens include the cached ones: `in` is the rest, so
//            in + cache read + cache write is the prompt (capture.ts ctxOf), as on the Anthropic wire.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../harness/types.ts').Json;
type Stream = import('../harness/types.ts').Stream;
type Wire = import('../harness/types.ts').Wire;

const { summary, textOf } = require('./summary.ts');

const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const isSystem = (m: Json) => !!m && (m.role === 'system' || m.role === 'developer');

/** Pure: one tool as Anthropic-style {name, description, input_schema} (toolsTs.ts renders them). */
function toolOf(t: Json): Json {
  const f = t && t.type === 'function' && t.function ? t.function : null;
  if (!f) return { name: String((t && (t.name || t.type)) || '?'), description: String((t && t.description) || ''), input_schema: { type: 'object' } };
  return { name: String(f.name || '?'), description: String(f.description || ''), input_schema: f.parameters || { type: 'object' } };
}

/** Pure: the core-four facts of one Chat Completions request body. */
function summarizeRequest(body: Json): Json {
  const msgs: Json[] = Array.isArray(body.messages) ? body.messages : [];
  const r = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning : null;
  return summary({
    model: body.model,
    effort: (r && r.effort) || body.reasoning_effort,
    thinking: r ? (r.enabled === false ? 'off' : 'on') : null,
    maxTokens: body.max_tokens || body.max_completion_tokens,
    system: msgs.filter(isSystem).map((m) => textOf(m.content)),
    tools: Array.isArray(body.tools) ? body.tools.map(toolOf) : [],
    messages: msgs.filter((m) => !isSystem(m)),
  });
}

/** Pure (mutates s): an OpenAI `usage` object into the stream: tokens split as capture.ts keeps them, the reported cost. */
function takeUsage(s: Stream, u: Json) {
  const pd = u.prompt_tokens_details || {};
  const cd = u.completion_tokens_details || {};
  const cr = n(pd.cached_tokens);
  const cw = n(pd.cache_write_tokens);
  s.usage = { in: Math.max(0, n(u.prompt_tokens) - cr - cw), out: n(u.completion_tokens), cr, cw5: cw, cw1: 0 };
  s.reasoning = n(cd.reasoning_tokens);
  if (u.cost != null && Number.isFinite(Number(u.cost))) s.cost = Number(u.cost);
}

const newSse = (): Stream => ({ buf: '', model: null, usage: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, reasoning: 0, cost: null, firstAt: null, stop: null, error: null });

/** Pure: does a streamed delta carry the first generated token (text, reasoning or a tool call)? */
const produces = (d: Json): boolean => !!d && (!!d.content || !!d.reasoning || !!d.reasoning_content || (Array.isArray(d.tool_calls) && d.tool_calls.length > 0));

/** Pure (mutates s): one chunk object, streamed or whole. */
function take(s: Stream, o: Json, now: number | null) {
  if (o.model) s.model = String(o.model);
  if (o.error) s.error = String(o.error.code || o.error.message || 'error');
  for (const c of Array.isArray(o.choices) ? o.choices : []) {
    if (now != null && s.firstAt == null && produces(c.delta)) s.firstAt = now;
    if (c.finish_reason) s.stop = String(c.finish_reason);
  }
  if (o.usage && typeof o.usage === 'object') takeUsage(s, o.usage);
}

/** Pure (mutates s): feed a chunk of an SSE reply; a line split across chunks waits in `buf`. */
function feedSse(s: Stream, chunk: string, now: number): Stream {
  const lines = (s.buf + chunk).split('\n');
  s.buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let o: Json;
    try { o = JSON.parse(data); } catch { continue; }
    take(s, o, now);
  }
  return s;
}

/** Pure (mutates s): a whole JSON reply (not streamed). */
function feedJson(s: Stream, o: Json): Stream {
  take(s, o || {}, null);
  return s;
}

const wire: Wire = {
  name: 'openai',
  isCall: (method, rest) => method === 'POST' && /\/chat\/completions\/?$/.test(rest),
  summarize: summarizeRequest,
  newStream: newSse,
  feed: feedSse,
  feedJson,
  cost: () => null, // no list prices here: OpenRouter reports each call's cost itself (Stream.cost)
  errorBody: (message) => ({ error: { message, code: 502, type: 'api_error' } }),
};

module.exports = { wire, summarizeRequest, toolOf, newSse, feedSse, feedJson };
