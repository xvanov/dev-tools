'use strict';

// opencode as a core-four harness (docs/native/CORE-FOUR.md, D35–D37).
//
// opencode gives far more over its own HTTP API than Claude Code does (lib/opencodeApi.ts):
//   context  GET /session/{id} (cumulative tokens and REAL cost, current model and effort variant, agent) +
//            GET /session/{id}/message?limit=N (per reply usage, tool parts, compaction parts); the window is
//            the model's limit.context from GET /config/providers.
//   model    the same, and GET /config/providers for every model's price, context and variants (the registry;
//            `opencode models --verbose` when no session is running).
//   prompt   not on the API. OpenRouter calls go through sessiond's capture proxy (withJarvis points the
//   + tools  provider's baseURL at /cf/<id>/openrouter/api/v1): the exact system prompt and tool list as sent,
//            usage with OpenRouter's reported cost, time to first token, tokens/s (proxy.ts, wire/openai.ts).
//            Other providers (opencode's own free models): the plugin opencode/jarvis-core-four.js sends the
//            system prompt from the `experimental.chat.system.transform` hook to /cf/<id>/_record (record()
//            below), with the tools from GET /experimental/tool?provider&model, the set offered for that
//            model before the agent's permission rules. Both land in the same capture store as Claude's.
//   core_four  the MCP server at /cf/<id>/mcp (mcp.ts), added to the config as `jarvis` (jarvis_core_four).
//
// Control is live, through the plugin. Verified on opencode 1.18.15: POST /api/session/{id}/model and /agent
// change the session record, but the terminal UI sends its OWN model and agent with every prompt, and a restart
// with `--session <id> -m <model>` keeps the conversation's last model. What works is the plugin's hooks: on
// each new user message it applies the session's Change (its *steer*, GET /cf/<id>/_steer: model, effort
// variant, agent, extra system text, tools on/off), on each call of the main agent an own system prompt, on
// every call the output cap. Compaction is the TUI's own command (POST /tui/execute-command). The steer is held
// by sessiond and kept in the session's archive entry, so it survives a sessiond restart and a restore.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./types.ts').Json;
type Entry = import('./types.ts').Entry;
type Change = import('./types.ts').Change;
type Harness = import('./types.ts').Harness;
type Applied = import('./types.ts').Applied;

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const capture = require('../capture.ts');
const { argsOf } = require('../render.ts');
const { parseChange, mergeChange, fieldsOf, tierChange, describe } = require('../change.ts');
const stackLib = require('../stack.ts');

const TURNS = 60;
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function request(port: number, method: string, p: string, body: Json | null, timeoutMs = 8000): Promise<Json> {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method, timeout: timeoutMs, headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res: any) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { s += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(Object.assign(new Error(`opencode ${res.statusCode} on ${p}: ${s.slice(0, 200)}`), { status: res.statusCode }));
        try { resolve(s ? JSON.parse(s) : null); } catch { resolve({ text: s }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

/** A live session's opencode API port, or null (not opencode, or its API is not up). */
function portOf(session: Json | null | undefined): number | null {
  return session && session.kind === 'opencode' && session._opencodeApi && session._opencodeApi.ready && session.opencodePort ? session.opencodePort : null;
}

// ---- the registry: every model's price, context and variants ----

const registryCache = new Map<number, { at: number; models: Map<string, Json> }>();

/** opencode's CLI (lib/opencodeBin.ts: OPENCODE_BIN, else ~/.opencode/bin, else PATH), for what must work with no opencode session running. */
function cli(args: string[], timeoutMs = 30_000): Promise<string> {
  const { execFile } = require('child_process');
  const env = { ...process.env, ...providerEnv({}) };
  const bin = require('../../opencodeBin.ts').opencodeBin() || 'opencode';
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err: Error | null, out: string) => (err ? reject(err) : resolve(String(out))));
  });
}

const modelInfo = (provider: string, m: Json): Json => ({ provider, id: m.id, name: m.name || m.id, cost: m.cost || null, limit: m.limit || null, variants: m.variants ? Object.keys(m.variants) : [], reasoning: !!m.capabilities?.reasoning });

/** Pure: `opencode models --verbose` output (a `provider/model` line, then that model's JSON) as the registry. */
function parseModelsVerbose(text: string): Map<string, Json> {
  const models = new Map<string, Json>();
  for (const block of String(text || '').split(/\n(?=[A-Za-z0-9._-]+\/\S+\n\{)/)) {
    const nl = block.indexOf('\n');
    if (nl < 0) continue;
    const key = block.slice(0, nl).trim();
    let m: Json;
    try { m = JSON.parse(block.slice(nl + 1)); } catch { continue; }
    const slash = key.indexOf('/');
    models.set(key, { ...modelInfo(key.slice(0, slash), m), id: key.slice(slash + 1) });
  }
  return models;
}

/**
 * provider/model -> {name, cost, limit, variants, reasoning}: from a running session's API (`port`), cached 10
 * minutes per port, else from `opencode models --verbose` (a few seconds; cached an hour, port 0).
 */
async function registry(port: number | null): Promise<Map<string, Json>> {
  if (!port) {
    const hit = registryCache.get(0);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.models;
    const models = parseModelsVerbose(await cli(['models', '--verbose'], 60_000));
    if (models.size) registryCache.set(0, { at: Date.now(), models });
    return models;
  }
  const hit = registryCache.get(port);
  if (hit && Date.now() - hit.at < 600_000) return hit.models;
  const j = await request(port, 'GET', '/config/providers', null);
  const models = new Map<string, Json>();
  for (const p of (j && j.providers) || []) {
    for (const m of Object.values(p.models || {}) as Json[]) models.set(`${p.id}/${m.id}`, modelInfo(p.id, m));
  }
  registryCache.set(port, { at: Date.now(), models });
  return models;
}

async function agents(port: number): Promise<Json[]> {
  const list = await request(port, 'GET', '/agent', null);
  return (Array.isArray(list) ? list : []).filter((a: Json) => a.mode !== 'subagent' && !a.hidden).map((a: Json) => ({ name: a.name, description: a.description || '', native: !!a.native }));
}

// ---- context: the session and its recent messages ----

/**
 * Pure: the view harness/claude.ts tallyView gives for Claude, from opencode's session and its newest messages.
 * Costs are opencode's own (real, per provider price), not list-price estimates.
 */
function viewFrom(session: Json, messages: Json[], window: number | null): Json {
  const round = capture.round;
  const tok = session?.tokens || {};
  const turns: Json[] = [];
  const tools: Record<string, number> = {};
  // Skills loaded through the `skill` tool ({name} is its input), by name: the window's share of them.
  const skills: Record<string, number> = {};
  let errors = 0;
  const compactions: Json[] = [];
  let lastCtx = 0;
  let lastModel: string | null = session?.model ? `${session.model.providerID}/${session.model.id}` : null;
  // Speed (ia3-1's footer TPS): output tokens over the seconds the provider spent answering, which is a
  // reply's wall time minus the time its tools ran.
  let tpsOut = 0;
  let tpsMs = 0;
  for (const m of messages || []) {
    const info = m.info || m;
    const parts: Json[] = m.parts || [];
    for (const p of parts) {
      if (p.type === 'compaction') compactions.push({ at: info.time?.created ? new Date(info.time.created).toISOString() : null, trigger: p.auto ? 'auto' : 'manual', pre: null, post: null });
    }
    if (info.role !== 'assistant') continue;
    const t = info.tokens || {};
    const ctx = num(t.input) + num(t.cache?.read) + num(t.cache?.write);
    if (ctx) lastCtx = ctx;
    if (info.modelID) lastModel = `${info.providerID}/${info.modelID}`;
    const names: string[] = [];
    let text = '';
    let toolMs = 0;
    for (const p of parts) {
      if (p.type === 'tool') {
        const ts = p.state?.time || {};
        if (num(ts.end) > num(ts.start)) toolMs += num(ts.end) - num(ts.start);
        names.push(String(p.tool));
        tools[p.tool] = (tools[p.tool] || 0) + 1;
        const skill = p.tool === 'skill' ? String(p.state?.input?.name || '').trim() : '';
        if (skill) skills[skill] = (skills[skill] || 0) + 1;
        if (p.state?.status === 'error') errors++;
      } else if (p.type === 'text' && !text) text = String(p.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    }
    const wall = num(info.time?.completed) - num(info.time?.created);
    const outTok = num(t.output) + num(t.reasoning);
    if (wall > 0 && outTok > 0 && wall - toolMs > 50) { tpsOut += outTok; tpsMs += wall - toolMs; }
    turns.push({
      at: info.time?.created ? new Date(info.time.created).toISOString() : null, model: info.modelID ? `${info.providerID}/${info.modelID}` : null,
      agent: info.agent || info.mode || null, in: num(t.input), out: num(t.output) + num(t.reasoning), cache_read: num(t.cache?.read), cache_write: num(t.cache?.write),
      context: ctx, cost_usd: round(num(info.cost)), text, tools: names, summary: !!info.summary,
    });
  }
  const win = window && window > 0 ? Math.max(window, lastCtx) : null;
  // `model` is what the NEXT call uses (the session's setting); `last_model` is what answered last.
  const current = session?.model ? `${session.model.providerID}/${session.model.id}` : null;
  return {
    harness: 'opencode',
    model: current || lastModel,
    last_model: lastModel,
    variant: session?.model?.variant || null,
    agent: session?.agent || null,
    context: { tokens: lastCtx, window: win, pct: win ? round((100 * lastCtx) / win, 1) : null },
    totals: {
      in: num(tok.input), out: num(tok.output) + num(tok.reasoning), cache_read: num(tok.cache?.read), cache_write: num(tok.cache?.write),
      cost_usd: round(num(session?.cost)), messages: turns.length, cost_is: 'opencode (real provider price)',
    },
    tps: tpsMs > 0 ? Math.round((tpsOut / tpsMs) * 1000) : null,
    compactions,
    tools,
    tool_calls: Object.values(tools).reduce((a, b) => a + b, 0),
    tool_errors: errors,
    skills,
    turns: turns.slice(-TURNS),
    window_note: 'tool and compaction counts cover the newest messages only',
  };
}

/** Pure: opencode messages ([{info, parts}], from GET /session/:id/message or `opencode export`) as entries. */
function entriesFrom(messages: Json[]): Entry[] {
  const out: Entry[] = [];
  for (const m of messages || []) {
    const info = m.info || {};
    const parts: Json[] = m.parts || [];
    for (const p of parts) if (p.type === 'compaction') out.push({ role: 'compaction', at: info.time?.created || null, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: null });
    if (info.role === 'user') {
      const text = parts.filter((p) => p.type === 'text' && !p.synthetic).map((p) => String(p.text || '')).join('\n\n')
        + parts.filter((p) => p.type === 'file').map((p) => (/^image\//.test(String(p.mime || '')) ? '\n[image]' : `\n[file ${p.filename || p.url || ''}]`)).join('');
      if (text.trim()) out.push({ role: 'user', at: info.time?.created || null, text, thinking: 0, tools: [], usage: null, cost: 0, model: null });
      continue;
    }
    if (info.role !== 'assistant') continue;
    const t = info.tokens || {};
    out.push({
      role: 'assistant', at: info.time?.created || null, model: info.modelID ? `${info.providerID}/${info.modelID}` : null,
      text: parts.filter((p) => p.type === 'text').map((p) => String(p.text || '')).join('\n\n'),
      thinking: num(t.reasoning),
      tools: parts.filter((p) => p.type === 'tool').map((p) => ({
        name: String(p.tool), args: argsOf(p.state?.input), ok: p.state?.status === 'completed' ? true : p.state?.status === 'error' ? false : null,
        size: String(p.state?.output ?? p.state?.error ?? '').length,
      })),
      usage: { in: num(t.input), out: num(t.output), cr: num(t.cache?.read), cw: num(t.cache?.write), reasoning: num(t.reasoning) },
      cost: num(info.cost),
    });
  }
  return out;
}

const SES = /^ses_[A-Za-z0-9]{6,64}$/;

/** A stored opencode session ({info, messages}) through its CLI: works after its terminal has closed. */
async function exportSession(sessionId: string): Promise<Json | null> {
  if (!SES.test(String(sessionId || ''))) return null;
  const out = await cli(['export', sessionId], 60_000);
  const start = out.indexOf('{');
  return start >= 0 ? JSON.parse(out.slice(start)) : null;
}

// ---- prompt and tools: the plugin's record ----

const toolsCache = new Map<string, { at: number; tools: Json[] }>();
/** The tools opencode offers for a model, as Anthropic-style {name, description, input_schema} (toolsTs.ts renders them). */
async function toolsFor(port: number, provider: string, model: string): Promise<Json[]> {
  const key = `${port}:${provider}/${model}`;
  const hit = toolsCache.get(key);
  if (hit && Date.now() - hit.at < 120_000) return hit.tools;
  const list = await request(port, 'GET', `/experimental/tool?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`, null);
  const tools = (Array.isArray(list) ? list : []).map((t: Json) => ({ name: String(t.id), description: String(t.description || ''), input_schema: t.parameters || { type: 'object' } }));
  toolsCache.set(key, { at: Date.now(), tools });
  return tools;
}

/** Pure: a plugin record (plus the tool list) as the request summary capture.ts record() stores. */
function summarizeRecord(rec: Json, allTools: Json[]): Json {
  // A tool the steer switched off was not offered: leave it out of what this call saw.
  const off = new Set(Array.isArray(rec.disabled_tools) ? rec.disabled_tools.map(String) : []);
  const tools = allTools.filter((t) => !off.has(String(t.name)));
  const system: string[] = Array.isArray(rec.system) ? rec.system.map(String) : [];
  const sysText = system.join('\n');
  const toolsText = JSON.stringify(tools);
  return {
    model: rec.provider && rec.model ? `${rec.provider}/${rec.model}` : rec.model || null,
    effort: rec.variant || rec.effort || null,
    thinking: null,
    max_tokens: rec.max_tokens || null,
    messages: null,
    agent: rec.agent || null,
    prompt_mode: rec.prompt_mode || null,
    variant: crypto.createHash('sha256').update(`${rec.agent || ''}\u0000${sysText}\u0000${toolsText}`).digest('hex').slice(0, 12),
    system,
    tools,
    tool_names: tools.map((t) => String(t.name)),
    chars: { system: sysText.length, tools: toolsText.length, messages: 0 },
  };
}

// ---- start: plugin, keys, the initial Change ----

const PLUGIN_FILE = path.join(__dirname, '..', '..', '..', 'opencode', 'jarvis-core-four.js');

/** Where a session's opencode reaches sessiond: the plugin's base, the OpenRouter proxy, the MCP server. */
interface Urls { cf: string | null; openrouter: string | null; mcp: string | null }

/** Pure: does a config's OpenRouter provider go through `proxy` (the base URL withJarvis sets)? */
const proxiedOpenrouter = (config: Json, proxy: string | null): boolean => !!proxy && config?.provider?.openrouter?.options?.baseURL === `${proxy}/api/v1`;

/**
 * Pure: an opencode config with what termhub adds, merged into the caller's, never replacing what it says:
 *   plugin                       the Jarvis plugin, added to the `plugin` list
 *   provider.openrouter.options  baseURL = the session's proxy + /api/v1 (opencode's default is
 *                                https://openrouter.ai/api/v1), so its OpenRouter calls are captured exactly;
 *                                a caller's own baseURL is kept (then they are not)
 *   mcp.jarvis                   the core_four tool (mcp.ts); a caller's own `jarvis` entry is kept
 */
function withJarvis(config: Json, plugin: string, u: Urls): Json {
  const out: Json = { ...config, plugin: Array.isArray(config.plugin) ? config.plugin.slice() : [] };
  if (!out.plugin.includes(plugin)) out.plugin.push(plugin);
  if (u.openrouter) {
    const provider: Json = { ...(config.provider || {}) };
    const or: Json = { ...(provider.openrouter || {}) };
    const options: Json = { ...(or.options || {}) };
    if (!options.baseURL) options.baseURL = `${u.openrouter}/api/v1`;
    provider.openrouter = { ...or, options };
    out.provider = provider;
  }
  if (u.mcp) {
    const servers: Json = { ...(config.mcp || {}) };
    if (!servers.jarvis) servers.jarvis = { type: 'remote', url: u.mcp, enabled: true };
    out.mcp = servers;
  }
  return out;
}

/**
 * The env an opencode session gets: OPENCODE_CONFIG_CONTENT (withJarvis over the caller's own: Build sends its
 * run's agent, permissions and MCP servers that way), JARVIS_CF_URL for the plugin, and JARVIS_PROXIED, the
 * providers whose calls the proxy records (the plugin then sends no record of its own for them). Config that is
 * not a JSON object is left alone, without the plugin.
 */
function configEnv(u: Urls, existing: Json = {}): Json {
  if (!u.cf) return {};
  const { pathToFileURL } = require('url');
  let config: Json = {};
  if (existing.OPENCODE_CONFIG_CONTENT) {
    try { config = JSON.parse(String(existing.OPENCODE_CONFIG_CONTENT)); } catch { return {}; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  }
  const merged = withJarvis(config, pathToFileURL(PLUGIN_FILE).href, u);
  const proxied = proxiedOpenrouter(merged, u.openrouter) ? ['openrouter'] : [];
  return { JARVIS_CF_URL: u.cf, JARVIS_PROXIED: proxied.join(','), OPENCODE_CONFIG_CONTENT: JSON.stringify(merged) };
}

/**
 * Provider keys an opencode session needs that live in the repo's .env under Jarvis's names (the process env
 * and the caller's env win): OPENROUTER_KEY becomes opencode's OPENROUTER_API_KEY. Read at each spawn, so a new
 * key takes effect on the next session without a restart.
 */
function providerEnv(existing: Json = {}, files?: string[]): Json {
  const out: Json = {};
  if (!existing.OPENROUTER_API_KEY && !process.env.OPENROUTER_API_KEY) {
    const dotenv = require('../../dotenv.ts');
    const hit = dotenv.lookup('OPENROUTER_API_KEY', files) || dotenv.lookup('OPENROUTER_KEY', files);
    if (hit) out.OPENROUTER_API_KEY = hit.value;
  }
  return out;
}

/** Pure: does an opencode command line choose its own model or conversation (then no default tier is applied)? */
function choosesModel(command: string): boolean {
  // `local-agent code` runs on the local model; a cloud default tier applied over it would send the code out.
  if (require('../../restore.ts').LOCAL_AGENT_CODE.test(String(command || '').trim())) return true;
  return /(^|\s)(-m|--model|-s|--session|-c|--continue)(=|\s|$)/.test(String(command || ''));
}

/**
 * Pure: the Change a new opencode session starts with, and a note when one was refused: a caller's JARVIS_STEER
 * (JSON; Build sends its run's effort and output cap that way), else the stack's default tier when the command
 * names no model (ia3-1 starts on a tier the same way). A default tier whose provider has no key is not
 * applied; the note says why.
 */
function initialChange(env: Json, command: string, stack: Json): { state: Change | null; note: string | null } {
  if (env.JARVIS_STEER) {
    let body: Json | null = null;
    try { body = JSON.parse(String(env.JARVIS_STEER)); } catch { body = null; }
    const r = body && typeof body === 'object' ? parseChange(body, { stack, harness: 'opencode' }) : { error: 'not a JSON object' };
    const state = r.change ? mergeChange({}, r.change) : null;
    if (state && Object.keys(state).length) return { state, note: null };
    return { state: null, note: `JARVIS_STEER ignored: ${r.error || 'it sets nothing'}` };
  }
  if (choosesModel(command)) return { state: null, note: null };
  const t = stackLib.defaultTier(stack, 'opencode');
  if (!t) return { state: null, note: null };
  if (/^openrouter\//.test(t.model) && !env.OPENROUTER_API_KEY && !process.env.OPENROUTER_API_KEY) {
    return { state: null, note: `The default tier (${t.alias}) is not available: no OpenRouter key (OPENROUTER_KEY in the repo .env). opencode stays on its own model.` };
  }
  return { state: mergeChange({}, tierChange(t)), note: null };
}

/** Run one of the TUI's own commands (agent.cycle, variant.cycle, session.compact) in that TUI. */
function tuiCommand(port: number, command: string): Promise<Json> {
  if (!/^(agent\.cycle|variant\.cycle|session\.compact)$/.test(command)) return Promise.reject(Object.assign(new Error('not an allowed TUI command'), { status: 400 }));
  return request(port, 'POST', '/tui/execute-command', { command });
}

/** Pure: the steer as the plugin reads it: the Change in force, with `variant` beside `effort` for plugins loaded before the rename. */
function pluginSteer(state: Change | null): Json {
  const s: Json = { ...(state || {}) };
  if (s.effort) s.variant = s.effort;
  return s;
}

// ---- the harness ----

const harness: Harness = {
  kind: 'opencode',
  controls: {
    tier: 'live', model: 'live', effort: 'live', agent: 'live', systemPrompt: 'live', appendPrompt: 'live',
    maxTokens: 'live', tools: 'live', permissionMode: 'unsupported', compact: 'live',
  },

  spawn(session, env, command) {
    const id = String(session.id);
    const url = capture.baseUrlFor(id);
    const add: Json = { ...providerEnv(env), ...configEnv({ cf: url, openrouter: capture.proxyUrlFor(id, 'openrouter'), mcp: capture.mcpUrlFor(id) }, env) };
    const merged = { ...env, ...add };
    // A restored session brings its Change back from the archive (Session's coreFourChange); a new one starts
    // on JARVIS_STEER or the default tier.
    if (!session.coreFourChange) {
      const init = initialChange(merged, command, stackLib.loadStack());
      session.coreFourChange = init.state;
      session.coreFourNote = init.note;
    }
    return { env: add, command, capturing: !!url && merged.JARVIS_CF_URL === url };
  },

  async view(session) {
    const port = portOf(session);
    if (!port || !session.agentSessionId) return null;
    const [s, msgs] = await Promise.all([
      request(port, 'GET', `/session/${encodeURIComponent(session.agentSessionId)}`, null),
      request(port, 'GET', `/session/${encodeURIComponent(session.agentSessionId)}/message?limit=${TURNS}`, null).catch(() => []),
    ]);
    let window: number | null = null;
    try {
      const reg = await registry(port);
      const key = s?.model ? `${s.model.providerID}/${s.model.id}` : null;
      window = key ? reg.get(key)?.limit?.context || null : null;
    } catch { /* no registry: no window */ }
    return viewFrom(s, Array.isArray(msgs) ? msgs : [], window);
  },

  current(session) {
    return { ...(session.coreFourChange || {}) };
  },

  async entries(src) {
    const live = src.session || null;
    const port = portOf(live);
    const ses = String((live ? live.agentSessionId : src.agentSession) || '');
    if (!live && !SES.test(ses)) throw Object.assign(new Error('agent_session: an opencode session id (ses_…)'), { status: 400 });
    let info: Json | null = null;
    let msgs: Json[] = [];
    if (port && ses) {
      info = await request(port, 'GET', `/session/${encodeURIComponent(ses)}`, null).catch(() => null);
      const got = await request(port, 'GET', `/session/${encodeURIComponent(ses)}/message`, null, 30_000).catch(() => []);
      msgs = Array.isArray(got) ? got : [];
    }
    if (!info && ses) {
      const ex = await exportSession(ses).catch((e: Error) => { if (!live) throw Object.assign(e, { status: 502 }); return null; });
      info = ex?.info || null;
      msgs = ex?.messages || [];
    }
    const entries = entriesFrom(Array.isArray(msgs) ? msgs : []);
    const model = [...entries].reverse().find((e) => e.model)?.model || (info?.model ? `${info.model.providerID}/${info.model.id}` : null);
    const effort = info?.model?.variant && info.model.variant !== 'default' ? info.model.variant : null;
    const reg = await registry(port).catch(() => null);
    const m = reg && model ? reg.get(model) : null;
    const prices = m?.cost ? { input: m.cost.input, output: m.cost.output, cache_read: m.cost.cache_read ?? m.cost.cache?.read, cache_write: m.cost.cache_write ?? m.cost.cache?.write } : null;
    return { entries, model, effort, window: m?.limit?.context || null, prices, file: ses ? `opencode ${ses}` : null, port };
  },

  async apply(session, change, actions): Promise<Applied> {
    if (!session.coreFourCapture) return { done: [], error: 'this opencode session was started without the Jarvis plugin; start a new one', status: 409 };
    if (actions.restart) return { done: [], error: 'opencode takes every change live: nothing to restart', status: 400 };
    if (change.model && !stackLib.PROVIDER_MODEL.test(change.model)) return { done: [], error: 'model: provider/model', status: 400 };
    const done: string[] = [];
    let state: Change | undefined;
    if (fieldsOf(change).length || change.clear) {
      const next: Change = mergeChange(session.coreFourChange || {}, change);
      state = next;
      session.coreFourChange = Object.keys(next).length ? next : null;
      done.push(Object.keys(next).length ? `steer: ${describe(next)} (from the next message)` : 'steer cleared');
    }
    if (actions.compact) {
      const port = portOf(session);
      if (!port) return { done, error: 'this opencode session has no API yet', status: 409, ...(state ? { state } : {}) };
      try { await tuiCommand(port, 'session.compact'); done.push('compacting'); } catch (e) { return { done, error: (e as Error).message, status: 502, ...(state ? { state } : {}) }; }
    }
    if (!done.length) return { done, error: 'nothing to do: send a Change (tier, model, effort, agent, systemPrompt, appendPrompt, maxTokens, tools, clear) or compact', status: 400 };
    return { done, ...(state ? { state } : {}) };
  },

  async record(session, rec) {
    const port = portOf(session);
    let tools: Json[] = [];
    if (port && rec.provider && rec.model) tools = await toolsFor(port, String(rec.provider), String(rec.model)).catch(() => []);
    capture.record(String(session.id), summarizeRecord(rec, tools));
  },
};

module.exports = { harness, request, portOf, cli, registry, parseModelsVerbose, agents, viewFrom, entriesFrom, exportSession, toolsFor, summarizeRecord, withJarvis, configEnv, providerEnv, choosesModel, initialChange, tuiCommand, pluginSteer, PLUGIN_FILE };
