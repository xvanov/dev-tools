'use strict';

// The capture proxy: sessiond serves /cf/<session>/<upstream>/<rest> and forwards it to that upstream
// untouched, recording each model call through the upstream's wire format (capture.ts). A session's harness
// points its API base at it (harness/claude.ts: ANTHROPIC_BASE_URL=…/cf/<id>/anthropic; verified with the
// subscription login on claude 2.1.334: the path prefix is kept).
//
// Requests and replies pass byte for byte, except `host`, `connection` and `accept-encoding` (dropped so the
// reply is plain SSE we can read usage from). The proxy never changes a request: what the panel shows is what
// the model got. If the upstream cannot be reached it answers 502 in the API's error shape and the CLI
// retries, as for any network error.
//
// A path with no known upstream segment (`/cf/<id>/v1/messages`, what Claude sessions started before the
// table existed send) goes to the default upstream, anthropic. Adding a provider is one UPSTREAMS entry.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Wire = import('./harness/types.ts').Wire;

const http = require('http');
const https = require('https');
const capture = require('./capture.ts');

/** Anthropic: TERMHUB_CF_UPSTREAM, else sessiond's own ANTHROPIC_BASE_URL (never a /cf/ loop), else the API. */
function anthropicBase(): URL {
  for (const v of [process.env.TERMHUB_CF_UPSTREAM, process.env.ANTHROPIC_BASE_URL]) {
    if (!v) continue;
    try {
      const u = new URL(v);
      if (!/\/cf\//.test(u.pathname)) return u;
    } catch { /* ignore */ }
  }
  return new URL('https://api.anthropic.com');
}

/** Upstream name (the path segment after the session id) → where it goes and how to read its calls. */
const UPSTREAMS: Record<string, { base: () => URL; wire: Wire }> = {
  anthropic: { base: anthropicBase, wire: require('./wire/anthropic.ts').wire },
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

/**
 * Serve /cf/<id>/…: forward to the upstream unchanged and record the call. Returns false when the path is not
 * ours. `known(id)` says whether the id is a live session (only those are recorded; anything else is still
 * forwarded — it is no more than a direct call to the API would be).
 */
function handleProxy(req: any, res: any, pathname: string, search: string, known: (id: string) => boolean): boolean {
  const r = route(pathname);
  if (!r) return false;
  const { id, rest } = r;
  const up = UPSTREAMS[r.upstream] as { base: () => URL; wire: Wire };
  const wire = up.wire;
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => { chunks.push(c); size += c.length; });
  req.on('end', () => {
    const body = Buffer.concat(chunks, size);
    let entry: Json | null = null;
    const t0 = Date.now();
    if (wire.isCall(req.method, rest) && capture.ID.test(id) && known(id) && size < 64 * 1024 * 1024) {
      try { entry = capture.record(id, wire.summarize(JSON.parse(body.toString('utf8')))); } catch { entry = null; }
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
        const end = Date.now();
        if (!isSse) {
          try { wire.feedJson(st, JSON.parse(Buffer.concat(json).toString('utf8'))); } catch { /* not JSON */ }
        }
        entry.status = u.statusCode;
        entry.model = st.model || entry.model;
        entry.usage = capture.usageJson(st.usage);
        entry.context = capture.ctxOf(st.usage);
        entry.cost_usd = capture.round(wire.cost(st.usage, entry.model));
        entry.stop = st.stop;
        if (st.error) entry.error = st.error;
        entry.ms = end - t0;
        entry.ttft_ms = st.firstAt != null ? st.firstAt - t0 : null;
        const genMs = st.firstAt != null ? end - st.firstAt : 0;
        entry.tps = genMs > 200 && st.usage.out ? capture.round(st.usage.out / (genMs / 1000), 1) : null;
        capture.touch(id);
      });
      u.on('error', () => res.destroy());
    });
    upReq.on('error', (e: Error) => {
      if (entry) { entry.status = 502; entry.error = e.message; }
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `termhub core-four proxy: ${e.message}` } }));
      } else res.destroy();
    });
    // The CLI cancelling (Esc) closes its side; stop the upstream call with it.
    res.on('close', () => { if (!res.writableFinished) upReq.destroy(); });
    upReq.end(body);
  });
  return true;
}

module.exports = { handleProxy, route, anthropicBase, UPSTREAMS };
