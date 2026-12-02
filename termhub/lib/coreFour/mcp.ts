'use strict';

// The `core_four` tool for both harnesses, as a tiny MCP server sessiond serves per live session at
// /cf/<session>/mcp (docs/native/CORE-FOUR.md, D37). Each harness is given the address at spawn (harness/*.ts):
// Claude Code by an `--mcp-config` file, opencode by an `mcp` entry in its config. The tool is ia3-1's:
// `core_four({output_dir?})` writes context.md, model.md, system-prompt.md and tools.md (files.ts, for that
// session) into output_dir (default tmp/core-four, relative to the session's directory; absolute and ~/ too),
// creating it and overwriting, and answers with the four absolute paths. Claude Code shows it as
// `mcp__jarvis__core_four`, opencode as `jarvis_core_four`.
//
// Streamable HTTP, the smallest part of it: JSON-RPC 2.0 over POST, answered with plain application/json
// (the spec allows it in place of an SSE stream); no session id, nothing pushed, so GET and DELETE are 405.
// Methods: initialize (the client's protocol version echoed when it is one of PROTOCOL_VERSIONS, else the
// newest), notifications/* (202, no body), ping, tools/list, tools/call; anything else is JSON-RPC -32601.
// Seen on 2026-12-02: Claude Code 2.1.334 and opencode 1.18.15 both ask for 2025-11-25. Claude Code first
// tries `server/discover` (protocol 2026-07-28); the -32601 makes it fall back to initialize.
// A request with an Origin header (a browser; the CLIs send none) is refused, the spec's guard against DNS
// rebinding, and the body must be JSON (a browser cannot send that cross-origin without asking first).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Newest first: the spec's dated versions (Claude Code and opencode ask for 2025-11-25). */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FILES = ['context.md', 'model.md', 'system-prompt.md', 'tools.md'];
const DEFAULT_DIR = 'tmp/core-four';
const MAX_BODY = 1024 * 1024;

const TOOL = {
  name: 'core_four',
  description: 'Write your own core four (context, model, system prompt, tools) to disk as context.md, model.md, system-prompt.md and tools.md. Returns the absolute paths of the four files.',
  inputSchema: {
    type: 'object',
    properties: { output_dir: { type: 'string', description: `Folder to write into: relative to the session directory, absolute, or ~/…. Default ${DEFAULT_DIR}.` } },
    additionalProperties: false,
  },
};

/** What the tool needs of its session: its directory and its four files. */
interface Ctx { cwd: string; dump: () => Promise<Record<string, string>> }

/** Pure: the folder to write into: `~/…` under the home folder, absolute as is, else relative to `cwd`. */
function outputDir(raw: unknown, cwd: string, home: string = os.homedir()): string {
  const v = typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_DIR;
  if (v === '~') return home;
  if (v.startsWith('~/')) return path.join(home, v.slice(2));
  return path.resolve(cwd || home, v);
}

/** Write the four into `dir` (created; files overwritten); the absolute paths, in FILES order. */
function writeFour(files: Record<string, string>, dir: string): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const out: string[] = [];
  for (const name of FILES) {
    if (typeof files[name] !== 'string') continue;
    const f = path.join(dir, name);
    fs.writeFileSync(f, files[name]);
    out.push(f);
  }
  return out;
}

const ok = (id: unknown, result: Json): Json => ({ jsonrpc: '2.0', id, result });
const fail = (id: unknown, code: number, message: string): Json => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
const text = (s: string, isError = false): Json => ({ content: [{ type: 'text', text: s }], isError });

/** Pure: the protocol version to answer an initialize with. */
function negotiate(asked: unknown): string {
  return typeof asked === 'string' && PROTOCOL_VERSIONS.includes(asked) ? asked : (PROTOCOL_VERSIONS[0] as string);
}

/** The core_four tool itself: a result, with isError on failure (the agent reads it; the protocol call succeeded). */
async function callCoreFour(args: Json, ctx: Ctx): Promise<Json> {
  if (args.output_dir !== undefined && typeof args.output_dir !== 'string') return text('core_four failed: output_dir must be a string', true);
  try {
    const paths = writeFour(await ctx.dump(), outputDir(args.output_dir, ctx.cwd));
    return text(paths.join('\n'));
  } catch (e) {
    return text(`core_four failed: ${(e as Error).message}`, true);
  }
}

/** One JSON-RPC message → its answer, or null for a notification (no id: nothing is answered). */
async function handleMessage(msg: Json, ctx: Ctx): Promise<Json | null> {
  if (msg && typeof msg === 'object' && msg.method === undefined && ('result' in msg || 'error' in msg)) return null; // a client's response: we ask nothing
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(msg && msg.id, -32600, 'Invalid Request');
  const { id, method } = msg;
  const params: Json = msg.params && typeof msg.params === 'object' ? msg.params : {};
  if (id === undefined || id === null) return null; // notifications/initialized, notifications/cancelled, …
  switch (method) {
    case 'initialize':
      return ok(id, { protocolVersion: negotiate(params.protocolVersion), capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'jarvis', version: '1.0.0' }, instructions: 'core_four writes this session\'s core four (context, model, system prompt, tools) as markdown files.' });
    case 'ping':
      return ok(id, {});
    case 'tools/list':
      return ok(id, { tools: [TOOL] });
    case 'tools/call':
      if (params.name !== TOOL.name) return fail(id, -32602, `Unknown tool: ${String(params.name)}`);
      return ok(id, await callCoreFour(params.arguments && typeof params.arguments === 'object' ? params.arguments : {}, ctx));
    default:
      return fail(id, -32601, `Method not found: ${method}`);
  }
}

function send(res: any, status: number, body: Json | null, headers: Json = {}) {
  const data = body == null ? '' : JSON.stringify(body);
  res.writeHead(status, { ...(body == null ? {} : { 'content-type': 'application/json' }), 'content-length': Buffer.byteLength(data), ...headers });
  res.end(data);
}

/** Serve one HTTP request to /cf/<id>/mcp for a live session. */
function serve(req: any, res: any, ctx: Ctx) {
  if (req.headers.origin) { req.resume(); return send(res, 403, fail(null, -32600, 'browser requests are not accepted')); }
  if (req.method !== 'POST') { req.resume(); return send(res, 405, fail(null, -32600, 'POST only: this server sends no stream'), { allow: 'POST' }); }
  if (!/application\/json/i.test(String(req.headers['content-type'] || ''))) { req.resume(); return send(res, 415, fail(null, -32600, 'content-type must be application/json')); }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
  req.on('end', async () => {
    if (size > MAX_BODY) return send(res, 413, fail(null, -32600, 'request too large'));
    let msg: Json;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, fail(null, -32700, 'Parse error')); }
    if (Array.isArray(msg)) return send(res, 400, fail(null, -32600, 'batches are not supported'));
    const answer = await handleMessage(msg, ctx).catch((e: Error) => fail(msg && msg.id, -32603, e.message));
    return answer ? send(res, 200, answer) : send(res, 202, null);
  });
}

module.exports = { serve, handleMessage, outputDir, writeFour, negotiate, PROTOCOL_VERSIONS, TOOL, FILES };
