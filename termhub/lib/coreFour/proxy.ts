'use strict';

// The capture proxy: sessiond serves /cf/<session>/<upstream>/<rest> and forwards it to that upstream
// untouched, recording each model call through the upstream's wire format (capture.ts). A session's harness
// points its API base at it at spawn:
//   anthropic   Claude Code: ANTHROPIC_BASE_URL=…/cf/<id>/anthropic (verified with the subscription login on
//               claude 2.1.334: the path prefix is kept), so /cf/<id>/anthropic/v1/messages →
//               https://api.anthropic.com/v1/messages.
//   openrouter  opencode: its OpenRouter provider's baseURL=…/cf/<id>/openrouter/api/v1 (its default is
//               https://openrouter.ai/api/v1; verified on opencode 1.18.15), so
//               /cf/<id>/openrouter/api/v1/chat/completions → https://openrouter.ai/api/v1/chat/completions.
//
// Requests and replies pass byte for byte, except `host`, `connection` and `accept-encoding` (dropped so the
// reply is plain SSE we can read usage from). Headers, Authorization among them, go to the upstream and nowhere
// else: only the wire's summary of the body is recorded. The proxy never changes a request: what the panel
// shows is what the model got. If the upstream cannot be reached it answers 502 in the API's error shape and
// the CLI retries, as for any network error.
//
// A path with no known upstream segment (`/cf/<id>/v1/messages`, what Claude sessions started before the
// table existed send) goes to the default upstream, anthropic. Adding a provider is one UPSTREAMS entry.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Wire = import('./harness/types.ts').Wire;
type Stream = import('./harness/types.ts').Stream;

const http = require('http');
const https = require('https');
const capture = require('./capture.ts');

/** Pure: the first of `values` that is a URL and not a /cf/ address (never a loop through ourselves), else `fallback`. */
function baseFrom(values: Array<string | undefined>, fallback: string): URL {
  for (const v of values) {
    if (!v) continue;
    try {
      const u = new URL(v);
      if (!/\/cf\//.test(u.pathname)) return u;
    } catch { /* ignore */ }
  }
  return new URL(fallback);
}

/** Anthropic: TERMHUB_CF_UPSTREAM, else sessiond's own ANTHROPIC_BASE_URL, else the API. */
const anthropicBase = (): URL => baseFrom([process.env.TERMHUB_CF_UPSTREAM, process.env.ANTHROPIC_BASE_URL], 'https://api.anthropic.com');
/** OpenRouter: TERMHUB_CF_OPENROUTER_UPSTREAM (tests), else openrouter.ai. */
const openrouterBase = (): URL => baseFrom([process.env.TERMHUB_CF_OPENROUTER_UPSTREAM], 'https://openrouter.ai');

/**
 * An upstream: where it goes, how to read its calls, and `provider`, the prefix a model id gets in the capture
 * (`openrouter/` + `deepseek/…`: the provider/model form opencode and the model stack name models by).
 */
interface Upstream { base: () => URL; wire: Wire; provider?: string }

/** Upstream name (the path segment after the session id) → where it goes and how to read its calls. */
const UPSTREAMS: Record<string, Upstream> = {
  anthropic: { base: anthropicBase, wire: require('./wire/anthropic.ts').wire },
  openrouter: { base: openrouterBase, wire: require('./wire/openai.ts').wire, provider: 'openrouter' },
};
const DEFAULT_UPSTREAM = 'anthropic';

/** Pure: split `/cf/<id>/<rest>` into the session id, the upstream and the path to forward; null when not ours. */
function route(pathname: string): { id: string; upstream: string; rest: string } | null {
  const m = /^\/cf\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return null;
  const id = decodeURIComponent(m[1] || '');
  let rest = m[2] || '/';
  let upstream = DEFAULT_UPSTREAM;
  const seg = /^\/([a-z0-9-]{1,32})(\/.*|$)/.exec(rest);
  if (seg && seg[1] && UPSTREAMS[seg[1]]) { upstream = seg[1]; rest = seg[2] || '/'; }
  return { id, upstream, rest };
}

/** Pure: a model id as the capture names it: `provider/model` for an upstream with a provider. */
function modelFor(up: Upstream, model: string | null): string | null {
  return model && up.provider && !model.startsWith(`${up.provider}/`) ? `${up.provider}/${model}` : model;
}

/** What a session adds to its calls' summaries (capture.ts annotate): null when the id is not a live session. */
type CallContext = (id: string) => { agent?: string | null; prompt_mode?: string | null } | null;

/**
 * Serve /cf/<id>/…: forward to the upstream unchanged and record the call. Returns false when the path is not
 * ours. `context(id)` is null unless the id is a live session (only those are recorded; anything else is still
 * forwarded — it is no more than a direct call to the API would be).
 */
function handleProxy(req: any, res: any, pathname: string, search: string, context: CallContext): boolean {
  const r = route(pathname);
  if (!r) return false;
  const { id, rest } = r;
  const up = UPSTREAMS[r.upstream] as Upstream;
  const wire = up.wire;
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => { chunks.push(c); size += c.length; });
  req.on('end', () => {
    const body = Buffer.concat(chunks, size);
    let entry: Json | null = null;
    const t0 = Date.now();
    const ctx = wire.isCall(req.method, rest) && capture.ID.test(id) && size < 64 * 1024 * 1024 ? context(id) : null;
    if (ctx) {
      try {
        const sum = wire.summarize(JSON.parse(body.toString('utf8')));
        entry = capture.record(id, capture.annotate({ ...sum, model: modelFor(up, sum.model) }, ctx));
      } catch { entry = null; }
    }
    const base = up.base();
    const target = new URL(base.pathname.replace(/\/$/, '') + rest + search, base);
    const headers: Json = { ...req.headers };
    delete headers.host; delete headers.connection; delete headers['accept-encoding']; delete headers['content-length'];
    if (body.length || req.method === 'POST') headers['content-length'] = String(body.length);
    const lib = target.protocol === 'http:' ? http : https;
    const upReq = lib.request(target, { method: req.method, headers }, (u: any) => {
      res.writeHead(u.statusCode, u.headers);
      const st = entry ? wire.newStream() : null;
      const isSse = /event-stream/.test(String(u.headers['content-type'] || ''));
      const json: Buffer[] = [];
      u.on('data', (c: Buffer) => {
        res.write(c);
        if (!st) return;
        if (isSse) wire.feed(st, c.toString('utf8'), Date.now());
        else if (json.length < 256) json.push(c);
      });
      u.on('end', () => {
        res.end();
        if (!entry || !st) return;
        if (!isSse) {
          try { wire.feedJson(st, JSON.parse(Buffer.concat(json).toString('utf8'))); } catch { /* not JSON */ }
        }
        finish(entry, st, wire, up, u.statusCode, t0, Date.now());
        capture.touch(id, entry);
      });
      u.on('error', () => res.destroy());
    });
    upReq.on('error', (e: Error) => {
      if (entry) { entry.status = 502; entry.error = e.message; }
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify(wire.errorBody(`termhub core-four proxy: ${e.message}`)));
      } else res.destroy();
    });
    // The CLI cancelling (Esc) closes its side; stop the upstream call with it.
    res.on('close', () => { if (!res.writableFinished) upReq.destroy(); });
    upReq.end(body);
  });
  return true;
}

/** Pure (mutates entry): a request entry filled in from its finished reply: status, usage, cost, speed. */
function finish(entry: Json, st: Stream, wire: Wire, up: Upstream, status: number, t0: number, end: number) {
  entry.status = status;
  entry.model = modelFor(up, st.model) || entry.model;
  entry.usage = capture.usageJson(st.usage, st.reasoning);
  entry.context = capture.ctxOf(st.usage);
  // The provider's own figure when it reports one (OpenRouter), else the wire's list-price estimate (Anthropic).
  const cost = st.cost != null ? st.cost : wire.cost(st.usage, entry.model);
  entry.cost_usd = cost == null ? null : capture.round(cost, 6);
  if (st.cost != null) entry.cost_is = 'reported';
  entry.stop = st.stop;
  if (st.error) entry.error = st.error;
  entry.ms = end - t0;
  entry.ttft_ms = st.firstAt != null ? st.firstAt - t0 : null;
  const genMs = st.firstAt != null ? end - st.firstAt : 0;
  entry.tps = genMs > 200 && st.usage.out ? capture.round(st.usage.out / (genMs / 1000), 1) : null;
}

module.exports = { handleProxy, route, anthropicBase, openrouterBase, modelFor, finish, UPSTREAMS };
