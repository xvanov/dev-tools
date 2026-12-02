'use strict';

// The capture store: what each model call of a termhub session actually got, whichever harness made it.
// Fed by the pass-through proxy (proxy.ts, Claude Code's API traffic) and by the opencode plugin's records
// (harness/opencode.ts). Keeps per session the system prompt verbatim and the tool list, one "variant" per
// distinct pair (the main agent, each subagent type, helper calls), plus per request: model, effort, message
// count, usage, time to first token and output tokens per second. Never the messages: the transcript has
// them, and storing every request would grow with the square of the conversation.
// Kept in memory and in <termhub data>/core-four/<session id>.json (30 days), so a finished Build run can
// still be read.
//
// Off switch: TERMHUB_CORE_FOUR=off (no env injected at spawn; /cf/* still forwards for a shell that already
// has the variable).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Usage = import('./harness/types.ts').Usage;

const fs = require('fs');
const path = require('path');
const { dataDir } = require('../paths.ts');
const { toolsToTs } = require('./toolsTs.ts');

let sessiondPort: number | null = null;
/** A termhub session id: what /cf/<id>/ and the capture file names accept. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUESTS_KEPT = 200;
/**
 * Helper calls (they write titles, summaries and compactions; they are not the agent you talk to), by the
 * agent name a harness reports. Never counted as the main agent. (The opencode plugin, which runs inside
 * opencode and cannot load this file, knows the same calls by their prompt's opening line.)
 */
const HELPER = /^(title|summary|compaction)$/;

const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
const ctxOf = (u: Usage) => u.in + u.cr + u.cw5 + u.cw1;
const usageJson = (u: Usage) => ({ in: u.in, out: u.out, cache_read: u.cr, cache_write: u.cw5 + u.cw1 });

function enabled(): boolean {
  return String(process.env.TERMHUB_CORE_FOUR || '').toLowerCase() !== 'off';
}
/** sessiond tells us its port when it listens; without it (tests, the front) no env is injected. */
function setPort(port: number | null) {
  sessiondPort = port;
  if (port) pruneOld();
}
/** A session's capture address, `http://127.0.0.1:<sessiond>/cf/<id>`; null when capture is off or the port is unknown. */
function baseUrlFor(id: string): string | null {
  if (!enabled() || !sessiondPort || !ID.test(id)) return null;
  return `http://127.0.0.1:${sessiondPort}/cf/${id}`;
}
/** The proxy address for one upstream (proxy.ts UPSTREAMS): `…/cf/<id>/<upstream>`. */
function proxyUrlFor(id: string, upstream: string): string | null {
  const base = baseUrlFor(id);
  return base && /^[a-z0-9-]{1,32}$/.test(upstream) ? `${base}/${upstream}` : null;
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
/** Mark a capture changed after a request entry was filled in (the proxy, when the reply ends). */
function touch(id: string) {
  const c = captures.get(id);
  if (c) persist(c);
}
/** Captures older than 30 days go; Build copies what it needs into its run folder. A restart's prompt file (*.md) lives as long as its session. */
function pruneOld() {
  try {
    const cutoff = Date.now() - 30 * 86_400_000;
    for (const f of fs.readdirSync(captureDir())) {
      const p = path.join(captureDir(), f);
      if (!f.endsWith('.md') && fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch { /* no dir yet */ }
}

/** Record one model call's summary (a wire format's or the plugin's); returns the request entry to fill in later. */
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

/** The capture as the panel shows it: variants without their text, newest requests, and request-level totals. */
function captureView(id: string): Json | null {
  const c = load(id);
  if (!c) return null;
  const reqs = c.requests;
  const done = reqs.filter((r) => r.usage);
  const tpsVals = done.map((r) => r.tps).filter((v) => typeof v === 'number');
  const variants = [...c.variants.values()]
    .map((v) => ({ variant: v.variant, model: v.model, agent: v.agent || null, count: v.count, first_at: v.first_at, last_at: v.last_at, chars: v.chars, tool_names: v.tool_names, tools: v.tool_names.length, preview: (v.system.find((s) => !/^x-anthropic-billing-header/.test(s)) || '').slice(0, 160) }))
    // The main agent: never a helper call; then most tools (subagents and side calls get fewer), most use,
    // the newest (a changed prompt is a new variant of the same agent), longest prompt.
    .sort((a, b) => Number(HELPER.test(a.agent || '')) - Number(HELPER.test(b.agent || '')) || b.tools - a.tools || b.count - a.count || String(b.last_at).localeCompare(String(a.last_at)) || (b.chars?.system || 0) - (a.chars?.system || 0));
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

module.exports = { ID, HELPER, enabled, setPort, baseUrlFor, proxyUrlFor, captureDir, load, record, touch, captureView, variantDetail, round, ctxOf, usageJson };
