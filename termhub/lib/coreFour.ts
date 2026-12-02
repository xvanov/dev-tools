'use strict';

// The core four of a Claude Code session: context, model, prompt, tools
// (docs/native/CORE-FOUR.md, after ia3-1's core-four Pi extension). Two sources:
//
//   1. The transcript (~/.claude/projects/<cwd>/<uuid>.jsonl), read incrementally:
//      per-reply token usage and notional cost, the context fill (the newest
//      reply's input + cache tokens against the model's window), compactions
//      (`system` lines with subtype compact_boundary), tool calls by name.
//      Works for every claude session, including ones started before this existed.
//
//   2. The capture proxy. A claude session termhub starts gets
//      ANTHROPIC_BASE_URL=http://127.0.0.1:<sessiond port>/cf/<session id>, so its
//      API requests pass through sessiond (verified with the subscription login on
//      claude 2.1.334: the path prefix is kept). Requests and replies go through
//      unchanged — except `accept-encoding`, dropped so the reply is plain SSE we
//      can read usage from — and the proxy keeps what the model actually got: the
//      system prompt verbatim and the tool list, one "variant" per distinct pair
//      (the main agent, each subagent type, Claude Code's small side calls), plus
//      per request: model, effort, message count, usage, time to first token and
//      output tokens per second. Never the messages: the transcript has them, and
//      storing every request would grow with the square of the conversation.
//      Kept in memory and in <termhub data>/core-four/<session id>.json, so a
//      finished Build run can still be read.
//
// Off switch: TERMHUB_CORE_FOUR=off (no env injected; /cf/* still forwards for a
// shell that already has the variable). Pure parts: feedTally, tallyView,
// summarizeRequest, feedSse, toolsToTs, schemaToTs, windowOf, costOf.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

/** JSON read or built key by key (lib/types.ts): loose until its producer is TypeScript. */
type Json = import('./types.ts').Json;

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { dataDir } = require('./paths.ts');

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
interface Usage { in: number; out: number; cr: number; cw5: number; cw1: number }
/** Pure: notional dollars for one reply's usage. */
function costOf(u: Usage, model: string | null | undefined): number {
  const p = priceOf(model);
  return (u.in * p.in + u.out * p.out + u.cr * p.in * 0.1 + u.cw5 * p.in * 1.25 + u.cw1 * p.in * 2) / 1e6;
}
const n = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
const ctxOf = (u: Usage) => u.in + u.cr + u.cw5 + u.cw1;

// ---- 1. the transcript, read incrementally ----

const TURNS_KEPT = 80;

interface Turn { id: string; at: string | null; model: string | null; usage: Usage; cost: number; text: string; tools: string[] }
interface Tally {
  file: string | null;
  offset: number;
  rest: string;
  model: string | null;
  totals: Usage;
  cost: number;
  messages: number;
  context: number;
  byId: Map<string, { usage: Usage; cost: number }>;
  turns: Turn[];
  compactions: Array<{ at: string | null; trigger: string; pre: number; post: number }>;
  tools: Record<string, number>;
  toolIds: Set<string>;
  errors: number;
  lastAt: string | null;
}

function newTally(file: string | null = null): Tally {
  return {
    file, offset: 0, rest: '', model: null, totals: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, cost: 0, messages: 0,
    context: 0, byId: new Map(), turns: [], compactions: [], tools: {}, toolIds: new Set(), errors: 0, lastAt: null,
  };
}

function usageOf(u: Json): Usage {
  const cc = (u && u.cache_creation) || {};
  const w5 = n(cc.ephemeral_5m_input_tokens);
  const w1 = n(cc.ephemeral_1h_input_tokens);
  return { in: n(u?.input_tokens), out: n(u?.output_tokens), cr: n(u?.cache_read_input_tokens), cw5: w5 + w1 ? w5 : n(u?.cache_creation_input_tokens), cw1: w1 };
}
function addUsage(into: Usage, u: Usage, sign: number) {
  into.in += sign * u.in; into.out += sign * u.out; into.cr += sign * u.cr; into.cw5 += sign * u.cw5; into.cw1 += sign * u.cw1;
}

/**
 * Pure (mutates the tally): feed a chunk of transcript text. A line split across chunks waits in
 * `rest`. One reply is written as several lines sharing `message.id` (one per content block), each
 * repeating the usage: the last one wins, so totals subtract what an id contributed before.
 */
function feedTally(t: Tally, chunk: string): Tally {
  const lines = (t.rest + chunk).split('\n');
  t.rest = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: Json;
    try { o = JSON.parse(line); } catch { continue; }
    const at: string | null = o.timestamp || null;
    if (at) t.lastAt = at;
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const m = o.compactMetadata || {};
      t.compactions.push({ at, trigger: String(m.trigger || 'unknown'), pre: n(m.preTokens), post: n(m.postTokens) });
      continue;
    }
    const m = o.message;
    if (!m || typeof m !== 'object') continue;
    if (o.type === 'assistant') {
      if (m.model && m.model !== '<synthetic>') t.model = m.model;
      const id = String(m.id || '');
      let turn = id ? t.turns.find((x) => x.id === id) : undefined;
      if (m.usage && id) {
        const u = usageOf(m.usage);
        const cost = costOf(u, m.model || t.model);
        const prev = t.byId.get(id);
        if (prev) { addUsage(t.totals, prev.usage, -1); t.cost -= prev.cost; } else t.messages++;
        addUsage(t.totals, u, 1);
        t.cost += cost;
        t.byId.set(id, { usage: u, cost });
        t.context = ctxOf(u);
        if (!turn) {
          turn = { id, at, model: m.model || null, usage: u, cost, text: '', tools: [] };
          t.turns.push(turn);
          if (t.turns.length > TURNS_KEPT) t.turns.shift();
        } else { turn.usage = u; turn.cost = cost; }
      }
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c && c.type === 'text' && turn && !turn.text) turn.text = String(c.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (c && c.type === 'tool_use' && c.id && !t.toolIds.has(c.id)) {
          t.toolIds.add(c.id);
          const name = String(c.name);
          t.tools[name] = (t.tools[name] || 0) + 1;
          if (turn) turn.tools.push(name);
        }
      }
    } else if (o.type === 'user' && Array.isArray(m.content)) {
      for (const c of m.content) if (c && c.type === 'tool_result' && c.is_error) t.errors++;
    }
  }
  return t;
}

const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const usageJson = (u: Usage) => ({ in: u.in, out: u.out, cache_read: u.cr, cache_write: u.cw5 + u.cw1 });

/** Pure: what the panel and the footer show from a tally. */
function tallyView(t: Tally): Json {
  const window = windowOf(t.model, t.context);
  return {
    file: t.file,
    model: t.model,
    context: { tokens: t.context, window, pct: window ? round((100 * t.context) / window, 1) : null },
    totals: { ...usageJson(t.totals), cost_usd: round(t.cost), messages: t.messages },
    compactions: t.compactions,
    tools: t.tools,
    tool_calls: Object.values(t.tools).reduce((a, b) => a + b, 0),
    tool_errors: t.errors,
    last_at: t.lastAt,
    turns: t.turns.map((x) => ({ at: x.at, model: x.model, ...usageJson(x.usage), context: ctxOf(x.usage), cost_usd: round(x.cost), text: x.text, tools: x.tools })),
  };
}

/** Read what was appended to `file` since the tally last looked; restart when the file changed or shrank. */
function readTally(t: Tally | null, file: string | null): Tally {
  if (!file) return newTally(null);
  if (!t || t.file !== file) t = newTally(file);
  let fd: number | null = null;
  try {
    const size = fs.statSync(file).size;
    if (size < t.offset) t = newTally(file);
    if (size === t.offset) return t;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(size - t.offset, 64 * 1024 * 1024));
    const got = fs.readSync(fd, buf, 0, buf.length, t.offset);
    // Cut at the last newline so a multi-byte character is never split between reads.
    const nl = buf.lastIndexOf(0x0a, got - 1);
    if (nl < 0) return t;
    feedTally(t, buf.subarray(0, nl + 1).toString('utf8'));
    t.offset += nl + 1;
  } catch {
    /* gone or unreadable: keep what we had */
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return t;
}

// ---- 2. the capture proxy ----

let sessiondPort: number | null = null;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUESTS_KEPT = 200;
/** opencode's helper agents: they write titles and summaries, they are not the agent you talk to. */
const HELPERS = /^(title|summary|compaction)$/;

function enabled(): boolean {
  return String(process.env.TERMHUB_CORE_FOUR || '').toLowerCase() !== 'off';
}
/** sessiond tells us its port when it listens; without it (tests, the front) no env is injected. */
function setPort(port: number | null) {
  sessiondPort = port;
  if (port) pruneOld();
}
/** The ANTHROPIC_BASE_URL a claude session gets, or null when capture is off or sessiond's port is unknown. */
function baseUrlFor(id: string): string | null {
  if (!enabled() || !sessiondPort || !ID.test(id)) return null;
  return `http://127.0.0.1:${sessiondPort}/cf/${id}`;
}
/** Where requests go: TERMHUB_CF_UPSTREAM, else sessiond's own ANTHROPIC_BASE_URL (never a /cf/ loop), else Anthropic. */
function upstreamBase(): URL {
  for (const v of [process.env.TERMHUB_CF_UPSTREAM, process.env.ANTHROPIC_BASE_URL]) {
    if (!v) continue;
    try {
      const u = new URL(v);
      if (!/\/cf\//.test(u.pathname)) return u;
    } catch { /* ignore */ }
  }
  return new URL('https://api.anthropic.com');
}

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => (b && typeof b === 'object' && typeof (b as Json).text === 'string' ? (b as Json).text : '')).join('');
  return '';
};

/**
 * Pure: the core-four facts of one Messages API request body. `variant` = hash of system + tools:
 * the same agent sends the same pair every turn, so a session has a handful of variants, not one
 * per request.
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

interface Sse { buf: string; model: string | null; usage: Usage; firstAt: number | null; stop: string | null; error: string | null }
const newSse = (): Sse => ({ buf: '', model: null, usage: { in: 0, out: 0, cr: 0, cw5: 0, cw1: 0 }, firstAt: null, stop: null, error: null });

/** Pure (mutates s): feed a chunk of a Messages SSE stream; picks out the model, usage, first-token time and stop reason. */
function feedSse(s: Sse, chunk: string, now: number): Sse {
  const lines = (s.buf + chunk).split('\n');
  s.buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    let o: Json;
    try { o = JSON.parse(line.slice(5).trim()); } catch { continue; }
    if (o.type === 'message_start' && o.message) {
      s.model = o.message.model || s.model;
      const u = usageOf(o.message.usage || {});
      s.usage = u;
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

interface Variant { variant: string; model: string | null; agent?: string | null; prompt_mode?: string | null; system: string[]; tools: Json[]; tool_names: string[]; chars: Json; count: number; first_at: string; last_at: string }
interface Capture { id: string; variants: Map<string, Variant>; requests: Json[]; dirty: boolean; timer: any }
const captures = new Map<string, Capture>();

function captureDir(): string {
  return path.join(dataDir(), 'core-four');
}
function fileFor(id: string): string {
  return path.join(captureDir(), `${id}.json`);
}
function load(id: string): Capture | null {
  if (!ID.test(id)) return null;
  const mem = captures.get(id);
  if (mem) return mem;
  try {
    const raw = JSON.parse(fs.readFileSync(fileFor(id), 'utf8'));
    const c: Capture = { id, variants: new Map(), requests: Array.isArray(raw.requests) ? raw.requests : [], dirty: false, timer: null };
    for (const v of raw.variants || []) c.variants.set(v.variant, v);
    captures.set(id, c);
    return c;
  } catch {
    return null;
  }
}
function persist(c: Capture) {
  c.dirty = true;
  if (c.timer) return;
  c.timer = setTimeout(() => {
    c.timer = null;
    if (!c.dirty) return;
    c.dirty = false;
    try {
      fs.mkdirSync(captureDir(), { recursive: true });
      const tmp = `${fileFor(c.id)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ id: c.id, variants: [...c.variants.values()], requests: c.requests }));
      fs.renameSync(tmp, fileFor(c.id));
    } catch { /* a capture is a convenience; never fail the session over it */ }
  }, 1500);
  if (c.timer.unref) c.timer.unref();
}
/** Captures older than 30 days go; Build copies what it needs into its run folder. */
function pruneOld() {
  try {
    const cutoff = Date.now() - 30 * 86_400_000;
    for (const f of fs.readdirSync(captureDir())) {
      const p = path.join(captureDir(), f);
      if (!f.endsWith('.append.md') && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); // a restart's prompt file lives as long as its session
    }
  } catch { /* no dir yet */ }
}

function record(id: string, sum: Json): Json {
  let c = load(id);
  if (!c) { c = { id, variants: new Map(), requests: [], dirty: false, timer: null }; captures.set(id, c); }
  const now = new Date().toISOString();
  const v = c.variants.get(sum.variant);
  if (v) { v.count++; v.last_at = now; v.model = sum.model; if (sum.prompt_mode) v.prompt_mode = sum.prompt_mode; } else {
    c.variants.set(sum.variant, { variant: sum.variant, model: sum.model, agent: sum.agent || null, prompt_mode: sum.prompt_mode || null, system: sum.system, tools: sum.tools, tool_names: sum.tool_names, chars: sum.chars, count: 1, first_at: now, last_at: now });
  }
  const req: Json = { at: now, variant: sum.variant, model: sum.model, effort: sum.effort, thinking: sum.thinking, messages: sum.messages, chars: sum.chars, status: null, ...(sum.agent ? { agent: sum.agent } : {}), ...(sum.max_tokens ? { max_tokens: sum.max_tokens } : {}) };
  c.requests.push(req);
  if (c.requests.length > REQUESTS_KEPT) c.requests.splice(0, c.requests.length - REQUESTS_KEPT);
  persist(c);
  return req;
}

/**
 * Serve /cf/<id>/<rest>: forward to the upstream unchanged and record the request. Returns false when
 * the path is not ours. `known(id)` says whether the id is a live session (only those are recorded;
 * anything else is still forwarded — it is no more than a direct call to the API would be).
 */
function handleProxy(req: any, res: any, pathname: string, search: string, known: (id: string) => boolean): boolean {
  const m = /^\/cf\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return false;
  const id = decodeURIComponent(m[1] || '');
  const rest = m[2] || '/';
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => { chunks.push(c); size += c.length; });
  req.on('end', () => {
    const body = Buffer.concat(chunks, size);
    let entry: Json | null = null;
    const t0 = Date.now();
    if (req.method === 'POST' && /^\/v1\/messages\/?$/.test(rest) && ID.test(id) && known(id) && size < 64 * 1024 * 1024) {
      try { entry = record(id, summarizeRequest(JSON.parse(body.toString('utf8')))); } catch { entry = null; }
    }
    const base = upstreamBase();
    const target = new URL(base.pathname.replace(/\/$/, '') + rest + search, base);
    const headers: Json = { ...req.headers };
    delete headers.host; delete headers.connection; delete headers['accept-encoding']; delete headers['content-length'];
    if (body.length || req.method === 'POST') headers['content-length'] = String(body.length);
    const lib = target.protocol === 'http:' ? http : https;
    const up = lib.request(target, { method: req.method, headers }, (u: any) => {
      res.writeHead(u.statusCode, u.headers);
      const sse = entry ? newSse() : null;
      const isSse = /event-stream/.test(String(u.headers['content-type'] || ''));
      const json: Buffer[] = [];
      u.on('data', (c: Buffer) => {
        res.write(c);
        if (!sse) return;
        if (isSse) feedSse(sse, c.toString('utf8'), Date.now());
        else if (json.length < 256) json.push(c);
      });
      u.on('end', () => {
        res.end();
        if (!entry || !sse) return;
        const end = Date.now();
        if (!isSse) {
          try {
            const o = JSON.parse(Buffer.concat(json).toString('utf8'));
            sse.model = o.model || null; sse.usage = usageOf(o.usage || {}); sse.stop = o.stop_reason || null;
            if (o.type === 'error') sse.error = String(o.error?.type || 'error');
          } catch { /* not JSON */ }
        }
        entry.status = u.statusCode;
        entry.model = sse.model || entry.model;
        entry.usage = usageJson(sse.usage);
        entry.context = ctxOf(sse.usage);
        entry.cost_usd = round(costOf(sse.usage, entry.model));
        entry.stop = sse.stop;
        if (sse.error) entry.error = sse.error;
        entry.ms = end - t0;
        entry.ttft_ms = sse.firstAt != null ? sse.firstAt - t0 : null;
        const genMs = sse.firstAt != null ? end - sse.firstAt : 0;
        entry.tps = genMs > 200 && sse.usage.out ? round(sse.usage.out / (genMs / 1000), 1) : null;
        const c = captures.get(id);
        if (c) persist(c);
      });
      u.on('error', () => res.destroy());
    });
    up.on('error', (e: Error) => {
      if (entry) { entry.status = 502; entry.error = e.message; }
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `termhub core-four proxy: ${e.message}` } }));
      } else res.destroy();
    });
    // The CLI cancelling (Esc) closes its side; stop the upstream call with it.
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });
    up.end(body);
  });
  return true;
}

/** The capture as the panel shows it: variants without their text, newest requests, and request-level totals. */
function captureView(id: string): Json | null {
  const c = load(id);
  if (!c) return null;
  const reqs = c.requests;
  const done = reqs.filter((r) => r.usage);
  const tpsVals = done.map((r) => r.tps).filter((v) => typeof v === 'number');
  const counts = new Map<string, number>();
  for (const r of reqs) counts.set(r.variant, (counts.get(r.variant) || 0) + 1);
  // The main agent: the variant with the most tools (subagents and side calls get fewer), ties by use.
  const variants = [...c.variants.values()]
    .map((v) => ({ variant: v.variant, model: v.model, agent: v.agent || null, count: v.count, first_at: v.first_at, last_at: v.last_at, chars: v.chars, tool_names: v.tool_names, tools: v.tool_names.length, preview: (v.system.find((s) => !/^x-anthropic-billing-header/.test(s)) || '').slice(0, 160) }))
    // Helper calls (title, summary, compaction) never count as the main agent; then most tools,
    // most use, longest prompt.
    .sort((a, b) => Number(HELPERS.test(a.agent || '')) - Number(HELPERS.test(b.agent || '')) || b.tools - a.tools || b.count - a.count || (b.chars?.system || 0) - (a.chars?.system || 0));
  return {
    variants,
    main: variants[0]?.variant || null,
    requests: reqs.slice(-60),
    count: reqs.length,
    tps: tpsVals.length ? round(tpsVals.reduce((a, b) => a + b, 0) / tpsVals.length, 1) : null,
    last: reqs[reqs.length - 1] || null,
  };
}

/** One variant in full: the system prompt verbatim and the tools as TypeScript declarations. */
function variantDetail(id: string, variant: string): Json | null {
  const c = load(id);
  const v = c && c.variants.get(variant);
  if (!v) return null;
  const system = v.system.join('\n\n');
  return {
    variant: v.variant, model: v.model, agent: v.agent || null, prompt_mode: v.prompt_mode || null, count: v.count,
    system, system_chars: system.length, system_tokens_est: Math.round(system.length / 4),
    tools_ts: toolsToTs(v.tools), tools_tokens_est: Math.round(JSON.stringify(v.tools).length / 4),
    tool_names: v.tool_names,
  };
}

// ---- tools as TypeScript declarations (after ia3-1's /tools) ----

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
/** Pure: a JSON Schema as a TypeScript type. */
function schemaToTs(s: Json, indent = ''): string {
  if (!s || typeof s !== 'object') return 'unknown';
  if (Array.isArray(s.enum)) return s.enum.map((v: unknown) => JSON.stringify(v)).join(' | ') || 'never';
  if (s.const !== undefined) return JSON.stringify(s.const);
  for (const k of ['anyOf', 'oneOf']) if (Array.isArray(s[k])) return s[k].map((x: Json) => schemaToTs(x, indent)).join(' | ');
  if (Array.isArray(s.allOf)) return s.allOf.map((x: Json) => schemaToTs(x, indent)).join(' & ');
  const type = Array.isArray(s.type) ? s.type : [s.type];
  const one = (t: string): string => {
    if (t === 'string') return 'string';
    if (t === 'integer' || t === 'number') return 'number';
    if (t === 'boolean') return 'boolean';
    if (t === 'null') return 'null';
    if (t === 'array') {
      const item = schemaToTs(s.items, indent);
      return /[|&]/.test(item) ? `Array<${item}>` : `${item}[]`;
    }
    if (t === 'object' || (t === undefined && s.properties)) return objectToTs(s, indent);
    return 'unknown';
  };
  return type.map(one).join(' | ');
}
function objectToTs(s: Json, indent: string): string {
  const props = s.properties && typeof s.properties === 'object' ? Object.entries(s.properties) : [];
  if (!props.length) return s.additionalProperties ? `Record<string, ${schemaToTs(s.additionalProperties, indent)}>` : 'Record<string, unknown>';
  const req = new Set(Array.isArray(s.required) ? s.required : []);
  const inner = indent + '  ';
  const lines = props.map(([k, v]: [string, any]) => {
    const doc = v && v.description ? `${inner}/** ${String(v.description).replace(/\*\//g, '* /').replace(/\s+/g, ' ').slice(0, 300)} */\n` : '';
    return `${doc}${inner}${IDENT.test(k) ? k : JSON.stringify(k)}${req.has(k) ? '' : '?'}: ${schemaToTs(v, inner)};`;
  });
  return `{\n${lines.join('\n')}\n${indent}}`;
}
/** Pure: the tool list a request offered, as `declare function` lines with their descriptions. */
function toolsToTs(tools: Json[]): string {
  return tools.map((t) => {
    const name = String(t.name || t.type || 'tool');
    if (!t.input_schema) return `/** server tool: ${JSON.stringify(t.type || 'unknown')} */\ndeclare const ${IDENT.test(name) ? name : '_tool'}: unknown;`;
    const desc = String(t.description || '').trim();
    const doc = desc ? `/**\n${desc.split('\n').map((l) => ` * ${l.replace(/\*\//g, '* /')}`).join('\n')}\n */\n` : '';
    return `${doc}declare function ${IDENT.test(name) ? name : JSON.stringify(name)}(params: ${schemaToTs(t.input_schema)}): Promise<ToolResult>;`;
  }).join('\n\n');
}

// ---- 3. control in Run: restart Claude Code with changed flags, same conversation ----
//
// Claude Code's own /model and /effort also save the choice as the default for every new
// session (verified on 2.1.334: they write ~/.claude/settings.json), so termhub never types
// them. A change to the model, effort, permission mode, appended prompt or tool set restarts
// the CLI with new flags and `--resume <id>` instead: flags do not touch the defaults, and the
// conversation continues in the same transcript. A changed appended prompt also needs
// `--system-prompt-snapshot off`, because the CLI otherwise reuses the prompt it recorded on
// the first request verbatim on resume. Only /compact is typed live (it saves nothing).

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];
/** Flags that take no value; any other flag is read as taking one when the next token is not a flag. */
const BOOLEAN_FLAGS = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--strict-mcp-config', '--disable-slash-commands', '--verbose', '--continue', '-c', '--fork-session', '--ide', '--debug', '-d', '--print', '-p', '--bare', '--chrome', '--no-chrome']);
/** Flags whose values run until the next flag (commander variadics). */
const VARIADIC_FLAGS = new Set(['--mcp-config', '--allowedTools', '--allowed-tools', '--disallowedTools', '--disallowed-tools', '--add-dir', '--tools', '--plugin-dir', '--betas', '--file']);
/** The flags a relaunch owns: removed from the old command, then set from the change. */
const OWNED = new Set(['--model', '--effort', '--permission-mode', '--dangerously-skip-permissions', '--append-system-prompt', '--append-system-prompt-file', '--system-prompt-snapshot', '--tools', '--disallowedTools', '--disallowed-tools']);

/** Pure: split a command line into tokens, keeping quotes (the tokens are written back as typed). */
function tokenize(s: string): string[] {
  const out: string[] = [];
  const re = /\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+)+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) { if (m[1]) out.push(m[1]); }
  return out;
}
const unquote = (t: string) => t.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');

/** Pure: check a relaunch request. Returns {change} or {error}. Unset fields keep what the session has. */
function parseRelaunch(body: Json): { change?: Json; error?: string } {
  const b = body && typeof body === 'object' ? body : {};
  const change: Json = {};
  if (b.model != null) {
    if (!/^[A-Za-z0-9._\-[\]]{1,60}$/.test(String(b.model))) return { error: 'model: letters, digits, . _ - [ ] only' };
    change.model = String(b.model);
  }
  if (b.effort != null) {
    if (!EFFORT_LEVELS.includes(String(b.effort))) return { error: `effort: one of ${EFFORT_LEVELS.join(', ')}` };
    change.effort = String(b.effort);
  }
  if (b.permissionMode != null) {
    if (!PERMISSION_MODES.includes(String(b.permissionMode))) return { error: `permissionMode: one of ${PERMISSION_MODES.join(', ')}` };
    change.permissionMode = String(b.permissionMode);
  }
  if (b.appendPrompt != null) {
    if (typeof b.appendPrompt !== 'string' || b.appendPrompt.length > 50_000) return { error: 'appendPrompt: a string up to 50,000 characters' };
    change.appendPrompt = b.appendPrompt;
  }
  if (b.tools != null) {
    const t = String(b.tools).trim();
    if (!/^[A-Za-z0-9_,]*$/.test(t)) return { error: 'tools: "default", "" (none) or comma-separated built-in tool names' };
    change.tools = t;
  }
  if (b.disallowedTools != null) {
    const list = Array.isArray(b.disallowedTools) ? b.disallowedTools.map(String) : String(b.disallowedTools).split(',');
    const clean = list.map((x: string) => x.trim()).filter(Boolean);
    if (clean.length > 40 || clean.some((x: string) => !/^[A-Za-z0-9_*:().\-/ ]{1,120}$/.test(x))) return { error: 'disallowedTools: up to 40 rules like Bash(rm:*) or WebFetch' };
    change.disallowedTools = clean;
  }
  // `restart: true` alone restarts as is: a session started before capture existed gets it this way.
  if (!Object.keys(change).length && b.restart !== true) return { error: 'nothing to change' };
  return { change };
}

/** Write the appended prompt for a relaunch to <termhub data>/core-four/<agent session>.append.md; null on failure. */
function writeAppendPrompt(agentSessionId: string, text: string): string | null {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(agentSessionId)) return null;
  try {
    fs.mkdirSync(captureDir(), { recursive: true });
    const f = path.join(captureDir(), `${agentSessionId}.append.md`);
    fs.writeFileSync(f, text);
    return f;
  } catch {
    return null;
  }
}

/**
 * Pure: the command that brings a claude session back with `change` applied. Everything else on
 * the old command line is kept (MCP config, settings file, ...) except the first-message prompt
 * (a positional argument): the conversation is resumed, not started again. `promptFile` is where
 * the appended prompt was written (it goes by file: the text may hold quotes no shell agrees on).
 * The --resume itself is added by restoreClaudeCommand (lib/restore.ts).
 */
function relaunchCommand(command: string, agentSessionId: string, change: Json, promptFile: string | null): string {
  const { injectAfterClaudeExe, restoreClaudeCommand } = require('./restore.ts');
  const s = String(command || 'claude');
  const exe = /(^|[\\/\s"'])claude(?:\.exe|\.cmd)?(?=$|[\s"'])/i.exec(s);
  const start = exe ? exe.index + exe[0].length : s.length;
  const op = /\s(?:&&|\|\||;|\|)(?=\s|$)/.exec(s.slice(start));
  const end = op ? start + op.index : s.length;
  const toks = tokenize(s.slice(start, end));
  const keep: string[] = [];
  const had: Json = {};
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i] as string;
    if (!tok.startsWith('-')) continue; // a positional: the first-message prompt
    const [flag, inline] = tok.split(/=(.*)/s) as [string, string | undefined];
    const values: string[] = [];
    if (inline === undefined && !BOOLEAN_FLAGS.has(flag)) {
      while (i + 1 < toks.length && !(toks[i + 1] as string).startsWith('-')) {
        values.push(toks[++i] as string);
        if (!VARIADIC_FLAGS.has(flag)) break;
      }
    }
    if (OWNED.has(flag)) { had[flag] = inline !== undefined ? [inline] : values.map(unquote); continue; }
    keep.push(tok, ...values);
  }
  const flags: string[] = [];
  const old = (f: string) => (had[f] ? had[f] : null);
  const model = change.model ?? old('--model')?.[0];
  if (model) flags.push('--model', model);
  const effort = change.effort ?? old('--effort')?.[0];
  if (effort) flags.push('--effort', effort);
  const mode = change.permissionMode ?? (old('--permission-mode')?.[0] || (had['--dangerously-skip-permissions'] ? 'bypassPermissions' : null));
  if (mode === 'bypassPermissions') flags.push('--dangerously-skip-permissions');
  else if (mode) flags.push('--permission-mode', mode);
  if (change.appendPrompt !== undefined) {
    if (change.appendPrompt && promptFile) flags.push('--append-system-prompt-file', `"${promptFile}"`);
    flags.push('--system-prompt-snapshot', 'off');
  } else {
    if (had['--append-system-prompt']) flags.push('--append-system-prompt', `"${String(had['--append-system-prompt'][0]).replace(/"/g, '\\"')}"`);
    if (had['--append-system-prompt-file']) flags.push('--append-system-prompt-file', `"${had['--append-system-prompt-file'][0]}"`);
    if (had['--system-prompt-snapshot']) flags.push('--system-prompt-snapshot', had['--system-prompt-snapshot'][0]);
  }
  const tools = change.tools ?? old('--tools')?.join(',');
  if (tools != null) flags.push('--tools', `"${tools}"`);
  const deny: string[] = change.disallowedTools ?? [...(old('--disallowedTools') || []), ...(old('--disallowed-tools') || [])];
  // Last among the flags and as one comma-joined value: a variadic flag would swallow what follows it.
  const head = s.slice(0, start - (exe ? exe[0].length - (exe[1] || '').length : 0));
  const exeTok = exe ? exe[0].slice((exe[1] || '').length) : 'claude';
  let cmd = `${head}${exeTok} ${[...keep, ...flags].join(' ')}`.trim();
  if (deny.length) cmd += ` --disallowedTools "${deny.join(',')}"`;
  cmd += s.slice(end);
  return restoreClaudeCommand(injectAfterClaudeExe(cmd, ''), agentSessionId).replace(/\s{2,}/g, ' ').trim();
}

module.exports = {
  // transcript
  newTally, feedTally, tallyView, readTally, windowOf, costOf, priceOf,
  // capture
  enabled, setPort, baseUrlFor, upstreamBase, handleProxy, summarizeRequest, newSse, feedSse, record, captureView, variantDetail, load,
  // tools
  schemaToTs, toolsToTs,
  // control
  parseRelaunch, relaunchCommand, writeAppendPrompt, tokenize, EFFORT_LEVELS, PERMISSION_MODES,
};
