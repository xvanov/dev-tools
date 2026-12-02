'use strict';

// The core four of an opencode session (docs/native/CORE-FOUR.md, after lib/coreFour.ts for Claude),
// and the model stack both harnesses pick from.
//
// opencode gives far more over its own HTTP API than Claude Code does (lib/opencodeApi.ts), so
// there is no proxy here:
//
//   context  GET /session/{id} (cumulative tokens and REAL cost, current model and effort variant,
//            agent) + GET /session/{id}/message?limit=N (per reply usage, tool parts, compaction parts);
//            the window is the model's limit.context from GET /config/providers.
//   model    the same, and GET /config/providers for every model's price, context and variants.
//   prompt   not on the API: the plugin opencode/jarvis-core-four.js sends the system prompt from the
//            `experimental.chat.system.transform` hook to sessiond's /cf/<id>/_record, recorded into
//            the same capture store as Claude's (lib/coreFour.ts record).
//   tools    GET /experimental/tool?provider&model (id, description, JSON-schema parameters): the set
//            offered for that model, before the agent's permission rules.
//
// Control is live, no restart: POST /api/session/{id}/model {model:{providerID,id,variant}},
// /api/session/{id}/agent {agent}, /api/session/{id}/compact. These are opencode's new (v2) routes,
// marked experimental upstream; a failure is reported, never retried blindly.
//
// The model stack (termhub/model-stack.json, overridable at <termhub data>/model-stack.json) is
// ia3-1's idea: tiers with a label and a measured trade-off instead of a brand name. A tier names a
// harness (claude | opencode) and a model; price and context come from opencode's registry.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./types.ts').Json;

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { dataDir } = require('./paths.ts');

const TURNS = 60;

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

// ---- the registry: every model's price, context and variants ----

const registryCache = new Map<number, { at: number; models: Map<string, Json> }>();

/** opencode's CLI (OPENCODE_BIN, else on PATH), for what must work with no opencode session running. */
function cli(args: string[], timeoutMs = 30_000): Promise<string> {
  const { execFile } = require('child_process');
  const env = { ...process.env, ...providerEnv({}) };
  return new Promise((resolve, reject) => {
    execFile(process.env.OPENCODE_BIN || 'opencode', args, { env, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err: Error | null, out: string) => (err ? reject(err) : resolve(String(out))));
  });
}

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
    models.set(key, { provider: key.slice(0, slash), id: key.slice(slash + 1), name: m.name || m.id, cost: m.cost || null, limit: m.limit || null, variants: m.variants ? Object.keys(m.variants) : [], reasoning: !!m.capabilities?.reasoning });
  }
  return models;
}

/**
 * provider/model -> {name, cost, limit, variants, reasoning}: from a running session's API (`port`), cached
 * 10 minutes per port, else from `opencode models --verbose` (a few seconds; cached an hour, port 0).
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
    for (const m of Object.values(p.models || {}) as Json[]) {
      models.set(`${p.id}/${m.id}`, { provider: p.id, id: m.id, name: m.name || m.id, cost: m.cost || null, limit: m.limit || null, variants: m.variants ? Object.keys(m.variants) : [], reasoning: !!m.capabilities?.reasoning });
    }
  }
  registryCache.set(port, { at: Date.now(), models });
  return models;
}

// ---- context: the session and its recent messages ----

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * Pure: the same view lib/coreFour.ts tallyView gives for Claude, from opencode's session and its
 * newest messages. Costs are opencode's own (real, per provider price), not list-price estimates.
 */
function viewFrom(session: Json, messages: Json[], window: number | null): Json {
  const tok = session?.tokens || {};
  const turns: Json[] = [];
  const tools: Record<string, number> = {};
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
  // `model` is what the NEXT call uses (the session's setting, which a live switch changes);
  // `last_model` is what answered last.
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
    turns: turns.slice(-TURNS),
    window_note: 'tool and compaction counts cover the newest messages only',
  };
}

/** A stored opencode session ({info, messages}) through its CLI: works after its terminal has closed. */
async function exportSession(sessionId: string): Promise<Json | null> {
  if (!/^ses_[A-Za-z0-9]{6,64}$/.test(String(sessionId || ''))) return null;
  const out = await cli(['export', sessionId], 60_000);
  const start = out.indexOf('{');
  return start >= 0 ? JSON.parse(out.slice(start)) : null;
}

/** The live view of one opencode session; null when its API is not up. */
async function view(port: number, sessionId: string): Promise<Json | null> {
  if (!port || !sessionId) return null;
  const [s, msgs] = await Promise.all([
    request(port, 'GET', `/session/${encodeURIComponent(sessionId)}`, null),
    request(port, 'GET', `/session/${encodeURIComponent(sessionId)}/message?limit=${TURNS}`, null).catch(() => []),
  ]);
  let window: number | null = null;
  try {
    const reg = await registry(port);
    const key = s?.model ? `${s.model.providerID}/${s.model.id}` : null;
    window = key ? reg.get(key)?.limit?.context || null : null;
  } catch { /* no registry: no window */ }
  return viewFrom(s, Array.isArray(msgs) ? msgs : [], window);
}

// ---- prompt and tools: the plugin's record ----

const toolsCache = new Map<string, { at: number; tools: Json[] }>();
/** The tools opencode offers for a model, as Anthropic-style {name, description, input_schema} (lib/coreFour.ts renders them). */
async function toolsFor(port: number, provider: string, model: string): Promise<Json[]> {
  const key = `${port}:${provider}/${model}`;
  const hit = toolsCache.get(key);
  if (hit && Date.now() - hit.at < 120_000) return hit.tools;
  const list = await request(port, 'GET', `/experimental/tool?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`, null);
  const tools = (Array.isArray(list) ? list : []).map((t: Json) => ({ name: String(t.id), description: String(t.description || ''), input_schema: t.parameters || { type: 'object' } }));
  toolsCache.set(key, { at: Date.now(), tools });
  return tools;
}

/** Pure: a plugin record (plus the tool list) as the request summary lib/coreFour.ts record() stores. */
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

const PLUGIN_FILE = path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js');

/**
 * The env an opencode session gets so it loads the plugin. A caller's own OPENCODE_CONFIG_CONTENT (Build
 * sends its run's agent, permissions and MCP servers that way) keeps everything it says; the plugin is
 * added to its `plugin` list. Config that is not a JSON object is left alone, without the plugin.
 */
function pluginEnv(cfUrl: string | null, existing: Json = {}): Json {
  if (!cfUrl) return {};
  const { pathToFileURL } = require('url');
  const href = pathToFileURL(PLUGIN_FILE).href;
  let config: Json = {};
  if (existing.OPENCODE_CONFIG_CONTENT) {
    try { config = JSON.parse(String(existing.OPENCODE_CONFIG_CONTENT)); } catch { return {}; }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return {};
  }
  const plugins = Array.isArray(config.plugin) ? config.plugin.slice() : [];
  if (!plugins.includes(href)) plugins.push(href);
  return { JARVIS_CF_URL: cfUrl, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugin: plugins }) };
}

/**
 * Provider keys an opencode session needs that live in the repo's .env under Jarvis's names (the process
 * env and the caller's env win): OPENROUTER_KEY becomes opencode's OPENROUTER_API_KEY. Read at each spawn,
 * so a new key takes effect on the next session without a restart.
 */
function providerEnv(existing: Json = {}, files?: string[]): Json {
  const out: Json = {};
  if (!existing.OPENROUTER_API_KEY && !process.env.OPENROUTER_API_KEY) {
    const dotenv = require('./dotenv.ts');
    const hit = dotenv.lookup('OPENROUTER_API_KEY', files) || dotenv.lookup('OPENROUTER_KEY', files);
    if (hit) out.OPENROUTER_API_KEY = hit.value;
  }
  return out;
}

/** Pure: does an opencode command line choose its own model or conversation (then no default tier is applied)? */
function choosesModel(command: string): boolean {
  return /(^|\s)(-m|--model|-s|--session|-c|--continue)(=|\s|$)/.test(String(command || ''));
}

/** Pure: a tier as the steer the plugin applies. */
function tierSteer(t: Json): Json {
  const s: Json = { model: t.model, tier: t.alias };
  if (t.thinking) s.variant = t.thinking;
  if (t.maxTokens) s.maxTokens = t.maxTokens;
  return s;
}

/** The steer a new opencode session starts with: the stack's default tier, unless the command chose a model. */
function defaultSteer(command: string, stack: Json = loadStack()): Json | null {
  if (choosesModel(command) || !stack.default) return null;
  const t = stack.tiers.find((x: Json) => x.alias === stack.default);
  return t && t.harness === 'opencode' ? tierSteer(t) : null;
}

// ---- control: the steer ----
//
// Verified on opencode 1.18.15: POST /api/session/{id}/model and /agent change the session record,
// but the terminal UI sends its OWN model and agent with every prompt, and a restart with
// `--session <id> -m <model>` keeps the conversation's last model. What does work is the plugin's
// `chat.message` hook: it may set the new message's model, agent, effort variant, extra system text
// and tool on/off map. So termhub keeps a steer per session and the plugin applies it to every new
// message. Compaction and effort cycling are the TUI's own commands (POST /tui/execute-command).

/** Pure: check a steer change. Unset fields keep the current steer; null clears one; {clear: true} clears all. */
function parseSteer(body: Json, current: Json, stack: Json | null = null): { steer?: Json; error?: string } {
  const b = body && typeof body === 'object' ? body : {};
  const next: Json = b.clear === true ? {} : { ...(current || {}) };
  const set = (k: string, v: unknown) => { if (v === null) delete next[k]; else next[k] = v; };
  // A tier (ia3-1's `/model-stack <alias>`): its model, effort and output cap in one go.
  if (b.tier !== undefined && b.tier !== null) {
    const t = ((stack || loadStack()).tiers || []).find((x: Json) => x.alias === String(b.tier));
    if (!t) return { error: `tier: no tier "${b.tier}" in the model stack` };
    if (t.harness !== 'opencode') return { error: `tier: ${t.alias} runs in ${t.harness}, not opencode` };
    delete next.variant; delete next.maxTokens;
    Object.assign(next, tierSteer(t));
  }
  // Any other model change leaves the tier it came from.
  if (b.model !== undefined && b.tier === undefined) delete next.tier;
  if (b.model !== undefined) {
    if (b.model !== null && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._\-/]+$/.test(String(b.model))) return { error: 'model: provider/model' };
    set('model', b.model === null ? null : String(b.model));
  }
  if (b.variant !== undefined) {
    if (b.variant !== null && !/^[a-z0-9-]{1,20}$/.test(String(b.variant))) return { error: 'variant: a word like high' };
    set('variant', b.variant === null ? null : String(b.variant));
  }
  if (b.agent !== undefined) {
    if (b.agent !== null && !/^[A-Za-z0-9_-]{1,40}$/.test(String(b.agent))) return { error: 'agent: a name' };
    set('agent', b.agent === null ? null : String(b.agent));
  }
  if (b.appendPrompt !== undefined) {
    if (b.appendPrompt !== null && (typeof b.appendPrompt !== 'string' || b.appendPrompt.length > 50_000)) return { error: 'appendPrompt: a string up to 50,000 characters' };
    set('appendPrompt', b.appendPrompt ? b.appendPrompt : null);
  }
  if (b.systemPrompt !== undefined) {
    if (b.systemPrompt !== null && (typeof b.systemPrompt !== 'string' || b.systemPrompt.length > 200_000)) return { error: 'systemPrompt: a string up to 200,000 characters' };
    set('systemPrompt', b.systemPrompt ? b.systemPrompt : null);
  }
  if (b.maxTokens !== undefined) {
    const n = Number(b.maxTokens);
    if (b.maxTokens !== null && !(Number.isInteger(n) && n >= 256 && n <= 1_048_576)) return { error: 'maxTokens: a whole number from 256 to 1,048,576' };
    set('maxTokens', b.maxTokens === null ? null : n);
  }
  if (b.tools !== undefined) {
    if (b.tools !== null) {
      if (typeof b.tools !== 'object' || Array.isArray(b.tools)) return { error: 'tools: {name: true|false}' };
      const t: Json = {};
      for (const [k, v] of Object.entries(b.tools)) {
        if (!/^[A-Za-z0-9_.-]{1,80}$/.test(k) || typeof v !== 'boolean') return { error: 'tools: {name: true|false}' };
        t[k] = v;
      }
      set('tools', Object.keys(t).length ? t : null);
    } else set('tools', null);
  }
  return { steer: next };
}

/** Run one of the TUI's own commands (agent.cycle, variant.cycle, session.compact) in that TUI. */
function tuiCommand(port: number, command: string): Promise<Json> {
  if (!/^(agent\.cycle|variant\.cycle|session\.compact)$/.test(command)) return Promise.reject(Object.assign(new Error('not an allowed TUI command'), { status: 400 }));
  return request(port, 'POST', '/tui/execute-command', { command });
}

// API-level switches (they change the session record; see above for why the TUI path is the restart).


/** Switch the session's model (and effort variant); `model` is provider/model. */
async function switchModel(port: number, sessionId: string, model: string, variant: string | null): Promise<Json> {
  const slash = model.indexOf('/');
  if (slash < 1) throw Object.assign(new Error('model must be provider/model'), { status: 400 });
  const ref: Json = { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
  if (variant) ref.variant = variant;
  return request(port, 'POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model: ref });
}
function switchAgent(port: number, sessionId: string, agent: string): Promise<Json> {
  return request(port, 'POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, { agent });
}
function compact(port: number, sessionId: string): Promise<Json> {
  return request(port, 'POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, null, 120_000);
}
async function agents(port: number): Promise<Json[]> {
  const list = await request(port, 'GET', '/agent', null);
  return (Array.isArray(list) ? list : []).filter((a: Json) => a.mode !== 'subagent' && !a.hidden).map((a: Json) => ({ name: a.name, description: a.description || '', native: !!a.native }));
}

// ---- the model stack ----

/** Claude list prices ($ per 1M in / out) for tiers opencode's registry does not know. */
const CLAUDE: Record<string, { name: string; in: number; out: number; context: number }> = {
  haiku: { name: 'Claude Haiku 5.5', in: 1, out: 5, context: 1_000_000 },
  sonnet: { name: 'Claude Sonnet 5.5', in: 3, out: 15, context: 1_000_000 },
  opus: { name: 'Claude Opus 5.5', in: 5, out: 25, context: 1_000_000 },
  'claude-fable-5-2': { name: 'Claude Fable 5.2', in: 10, out: 50, context: 1_000_000 },
};

/** The stack file: <termhub data>/model-stack.json when present, else the one in the repo. Invalid rows are dropped with a reason. */
function loadStack(): Json {
  const candidates = [path.join(dataDir(), 'model-stack.json'), path.join(__dirname, '..', 'model-stack.json')];
  for (const file of candidates) {
    let raw: Json;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const tiers: Json[] = [];
    const skipped: string[] = [];
    for (const t of Array.isArray(raw.tiers) ? raw.tiers : []) {
      if (!t || !/^[a-z0-9-]{1,40}$/.test(String(t.alias || ''))) { skipped.push(`bad alias ${JSON.stringify(t && t.alias)}`); continue; }
      if (t.harness !== 'claude' && t.harness !== 'opencode') { skipped.push(`${t.alias}: harness must be claude or opencode`); continue; }
      if (!/^[A-Za-z0-9._\-[\]/]{1,80}$/.test(String(t.model || ''))) { skipped.push(`${t.alias}: bad model`); continue; }
      if (t.harness === 'opencode' && !String(t.model).includes('/')) { skipped.push(`${t.alias}: opencode models are provider/model`); continue; }
      const thinking = t.thinking || t.variant || null;
      if (thinking && !/^[a-z0-9-]{1,20}$/.test(String(thinking))) { skipped.push(`${t.alias}: bad thinking`); continue; }
      const maxTokens = t.maxTokens == null ? null : Number(t.maxTokens);
      if (maxTokens != null && !(Number.isInteger(maxTokens) && maxTokens >= 256)) { skipped.push(`${t.alias}: bad maxTokens`); continue; }
      tiers.push({ alias: t.alias, label: t.label || t.alias, harness: t.harness, model: t.model, thinking, variant: thinking, maxTokens, perf: Number.isFinite(t.perf) ? t.perf : null, note: t.note || '' });
    }
    const def = typeof raw.default === 'string' && tiers.some((t) => t.alias === raw.default) ? raw.default : null;
    if (raw.default && !def) skipped.push(`default: no tier "${raw.default}"`);
    return { file, tiers, skipped, default: def };
  }
  return { file: null, tiers: [], skipped: ['no model-stack.json'], default: null };
}

/** The stack with price, context and availability filled in (from `port`'s opencode registry when given). */
async function resolveStack(port: number | null): Promise<Json> {
  const stack = loadStack();
  let reg: Map<string, Json> | null = null;
  try { reg = await registry(port); } catch { reg = null; }
  const top = Math.max(1, ...stack.tiers.map((t: Json) => t.perf || 0));
  stack.tiers = stack.tiers.map((t: Json) => {
    const out = { ...t, perf: t.perf != null ? Math.round((100 * t.perf) / top) : null, name: t.model, cost_in: null as number | null, cost_out: null as number | null, context: null as number | null, variants: [] as string[], available: null as boolean | null, why: null as string | null, default: t.alias === stack.default };
    if (t.harness === 'claude') {
      const c = CLAUDE[t.model];
      if (c) Object.assign(out, { name: c.name, cost_in: c.in, cost_out: c.out, context: c.context, variants: ['low', 'medium', 'high', 'xhigh', 'max'], available: true });
    } else if (reg) {
      const m = reg.get(t.model);
      if (m) Object.assign(out, { name: m.name, cost_in: m.cost?.input ?? null, cost_out: m.cost?.output ?? null, context: m.limit?.context ?? null, variants: m.variants, available: true });
      else {
        out.available = false;
        const provider = String(t.model).split('/')[0];
        out.why = provider === 'openrouter' ? 'no OpenRouter key: set OPENROUTER_KEY in the repo .env, then start a new session' : `opencode does not offer ${t.model} (no key for ${provider}, or a wrong id)`;
      }
    }
    return out;
  });
  return stack;
}

module.exports = { view, viewFrom, registry, parseModelsVerbose, exportSession, cli, toolsFor, summarizeRecord, pluginEnv, providerEnv, choosesModel, tierSteer, defaultSteer, parseSteer, tuiCommand, switchModel, switchAgent, compact, agents, loadStack, resolveStack, request, PLUGIN_FILE };
