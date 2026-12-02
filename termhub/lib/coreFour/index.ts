'use strict';

// The core four of a termhub session — context, model, prompt, tools (docs/native/CORE-FOUR.md, after ia3-1's
// core-four Pi extension) — for both harnesses through one core (D37). This is the facade sessiond and
// lib/session.ts use; what differs per harness is behind harnessFor(kind) (harness/claude.ts,
// harness/opencode.ts, the Harness interface in harness/types.ts). Nothing outside harness/*.ts and
// harnessFor() asks which harness a session runs.
//
//   spawn(session, env, command)   what a session adds at start (capture, plugin, keys, the initial Change)
//   view(session)                  the panel's view: transcript half (harness), capture, controls, Change
//   summary(session)               the footer line, from the last view (refreshed in the background)
//   control(session, body, deps)   POST …/core-four/control: a Change (+ compact, restart, force), live or by
//                                  restart-and-resume (restartSession, which swaps the session in sessiond)
//   dumpSession / dumpClosed       the four as markdown (files.ts), live or closed
//   handleProxy                    /cf/<id>/<upstream>/…: the capture proxy (proxy.ts), each call annotated with
//                                  its session's Change in force (callContext)
//   handleMcp                      /cf/<id>/mcp: the core_four tool (mcp.ts) for a live session
//   modelStack                     GET /api/model-stack: the stack with prices, and a session's models/agents
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Harness = import('./harness/types.ts').Harness;
type Change = import('./harness/types.ts').Change;

const capture = require('./capture.ts');
const proxy = require('./proxy.ts');
const stackLib = require('./stack.ts');
const changeLib = require('./change.ts');
const { files } = require('./files.ts');
const mcp = require('./mcp.ts');
const memoryLib = require('./memory.ts');
const opencode = require('./harness/opencode.ts');
const claude = require('./harness/claude.ts');

const HARNESSES: Record<string, Harness> = { claude: claude.harness, opencode: opencode.harness };

/**
 * The harness a session kind runs in, or null. With `view`, a plain shell is read as Claude Code (someone may
 * be running `claude` in it by hand; its transcript is found by cwd), but nothing is injected into it.
 */
function harnessFor(kind: string, o: { view?: boolean } = {}): Harness | null {
  if (HARNESSES[kind]) return HARNESSES[kind] as Harness;
  if (o.view && kind === 'shell') return HARNESSES.claude as Harness;
  return null;
}

/** What a session adds when it starts: env, command, whether its model calls are captured. */
function spawn(session: Json, env: Json, command: string): { env: Json; command: string; capturing: boolean } {
  const h = harnessFor(String(session.kind));
  return h ? h.spawn(session, env, command) : { env: {}, command, capturing: false };
}

/** The core-four view of a live session, or null when there is nothing to show. Also refreshes the footer's copy. */
async function view(session: Json): Promise<Json | null> {
  const h = harnessFor(String(session.kind), { view: true });
  if (!h) return null;
  let transcript: Json | null = null;
  let error: string | null = null;
  try { transcript = await h.view(session); } catch (e) { error = (e as Error).message; }
  const cap = capture.captureView(String(session.id));
  if (!transcript && !cap && !session.coreFourCapture && !error) return null;
  if (transcript) transcript = withReportedCost(transcript, cap);
  const change = h.current(session);
  const v: Json = {
    id: session.id, kind: session.kind, harness: h.kind, command: session.command, agentSessionId: session.agentSessionId,
    capturing: !!session.coreFourCapture, live: true, controls: h.controls, change, change_line: changeLib.describe(change),
    note: session.coreFourNote || null, transcript, capture: cap, memory: memoryOf(transcript, cap, String(session.id), h.kind),
    ...(error ? { error } : {}),
  };
  session._cfView = { at: Date.now(), view: v };
  return v;
}

/**
 * Memory and skills (lib/coreFour/memory.ts): Claude Code's come from its transcript (the tally already has
 * them); opencode's from the main agent's captured system prompt ("Instructions from: …") and its skill tool.
 */
function memoryOf(transcript: Json | null, cap: Json | null, id: string, harness: string): Json | null {
  if (harness === 'claude') return transcript?.memory || null;
  const raw = cap?.main ? capture.load(id)?.variants.get(cap.main) : null;
  if (!raw) return null;
  const v = memoryLib.memoryView(null, { system: (raw.system || []).join('\n\n'), tools: raw.tools || [], harness });
  v.skills.invoked = skillsInvoked(cap?.skills_used, transcript);
  return v;
}

/**
 * Pure: the skills an opencode agent loaded, by name. The capture's record (every call, from the plugin) wins;
 * the transcript's names (opencode's newest messages only) fill in for a session whose plugin predates it; a
 * skill call with no name anywhere is still counted, as "(skill tool)".
 */
function skillsInvoked(captured: Json[] | null | undefined, transcript: Json | null): Json[] {
  if (Array.isArray(captured) && captured.length) return captured;
  const named: Record<string, number> = transcript?.skills || {};
  const out: Json[] = Object.entries(named).map(([name, count]) => ({ name, via: 'skill tool', at: null, count: Number(count) }));
  const unnamed = Number(transcript?.tools?.skill || 0) - out.reduce((t, x) => t + x.count, 0);
  if (unnamed > 0) out.push({ name: '(skill tool)', via: 'skill tool', at: null, count: unnamed });
  return out;
}

/**
 * Pure: a transcript whose real cost is the provider's own figure when the proxy saw one. opencode prices a
 * call from its registry (it undercounted OpenRouter 4 to 7 times in live runs, e.g. $0.0003 against OpenRouter's
 * $0.0020), so the cost OpenRouter reports on each reply wins; the harness's figure stays as `cost_harness_usd`.
 * Calls the proxy does not see (another provider) still count: the larger of the two is kept.
 */
function withReportedCost(t: Json, cap: Json | null): Json {
  const r = cap && cap.reported;
  if (!r || !t.totals || t.harness !== 'opencode') return t;
  const own = Number(t.totals.cost_usd) || 0;
  if (r.cost_usd <= own) return t;
  return { ...t, totals: { ...t.totals, cost_usd: r.cost_usd, cost_harness_usd: own, cost_is: `reported by the provider (${r.calls} call${r.calls === 1 ? '' : 's'})` } };
}

const SUMMARY_MS = 3000;

/** The footer line under a terminal: model, effort, context fill, cost, speed, tier. From the last view; null until there is one. */
function summary(session: Json): Json | null {
  if (!harnessFor(String(session.kind))) return null;
  const c = session._cfView;
  if ((!c || Date.now() - c.at > SUMMARY_MS) && !session._cfRefreshing) {
    session._cfRefreshing = true;
    view(session).catch(() => {}).finally(() => { session._cfRefreshing = false; });
  }
  const v = c && c.view;
  if (!v) return null;
  const t = v.transcript || {};
  const last = v.capture?.last || null;
  return {
    harness: v.harness,
    agent: t.agent || last?.agent || null,
    // The model that answered (opencode's session record holds the TUI's own pick, which a steer overrides).
    model: t.last_model || t.model || last?.model || null,
    effort: last?.effort || t.variant || null,
    ctxTokens: t.context?.tokens ?? null,
    ctxWindow: t.context?.window ?? null,
    ctxPct: t.context?.pct ?? null,
    costUsd: t.totals?.cost_usd ?? null,
    tps: t.tps ?? v.capture?.tps ?? null,
    tier: v.change?.tier || null,
    compactions: (t.compactions || []).length,
    capturing: v.capturing,
  };
}

/** The model stack resolved against a price registry: a live opencode API's (`port`), else opencode's CLI. */
async function stackFor(port: number | null): Promise<Json> {
  const reg = await opencode.registry(port).catch(() => null);
  return stackLib.resolveStack(stackLib.loadStack(), reg);
}

const disabledOf = (c: Change): string[] => (c.tools ? Object.keys(c.tools).filter((k) => (c.tools as Record<string, boolean>)[k] === false) : []);

/** The four files of a live session. */
async function dumpSession(session: Json, o: { full?: boolean; reveal?: boolean } = {}): Promise<Record<string, string>> {
  const h = harnessFor(String(session.kind), { view: true });
  if (!h) throw Object.assign(new Error('not an agent session'), { status: 400 });
  const c = h.current(session);
  return files(h, { agentSession: session.agentSessionId || null, capture: String(session.id), cwd: String(session.cwd || ''), session }, { tier: c.tier || null, disabled: disabledOf(c), full: !!o.full, reveal: o.reveal !== false }, stackFor);
}

/**
 * The four files of a closed session: `harness` (claude | opencode), `agent_session` (the Claude session uuid
 * or the opencode ses_… id), `capture` (the termhub session id its calls were captured under), `cwd`, `tier`,
 * `full`. The old `opencode=<ses_…>` is read as harness=opencode&agent_session=<ses_…>.
 */
async function dumpClosed(q: URLSearchParams): Promise<Record<string, string>> {
  const legacy = q.get('opencode');
  const kind = legacy ? 'opencode' : String(q.get('harness') || '');
  const agentSession = String((legacy || q.get('agent_session')) ?? '');
  const cap = String(q.get('capture') || '');
  const h = harnessFor(kind);
  if (!h) throw Object.assign(new Error('harness: claude or opencode'), { status: 400 });
  if (!agentSession) throw Object.assign(new Error('agent_session: the Claude session uuid or the opencode ses_… id'), { status: 400 });
  if (!capture.ID.test(cap)) throw Object.assign(new Error('capture: the termhub session id'), { status: 400 });
  const tier = q.get('tier');
  return files(h, { agentSession, capture: cap, cwd: String(q.get('cwd') || ''), session: null }, { tier: tier && /^[a-z0-9-]{1,40}$/.test(tier) ? tier : null, full: q.get('full') === '1' }, stackFor);
}

interface Deps { sessions: Map<string, Json>; archive: Json; Session: any; track: (s: Json) => void }

/**
 * Restart a session in place with a new command line and env spec: the old terminal is closed first (two CLIs
 * must never write one transcript), the new one takes its place in the archive with the same cwd, title,
 * size, links, rc setting and agent conversation.
 */
async function restartSession(old: Json, spec: { command: string; envSpec: Json | null }, d: Deps): Promise<Json> {
  d.archive.remove(old.id);
  d.sessions.delete(old.id);
  await old.kill();
  const session = new d.Session({
    cwd: old.cwd, command: spec.command, title: old.title, cols: old.cols, rows: old.rows,
    agentSessionId: old.agentSessionId, envSpec: spec.envSpec, links: old.links, noRc: old.noRc,
  });
  d.track(session);
  d.sessions.set(session.id, session);
  d.archive.upsert(session.archiveEntry());
  return session;
}

const isBuild = (s: Json) => /^build-/.test(String(s.links?.external || ''));

/**
 * POST /api/sessions/:id/core-four/control {…Change, compact?, restart?, force?}: check the Change once, refuse
 * what the harness does not support, and let the harness apply it — live (opencode; the new state is kept in
 * the archive entry) or by restart-and-resume (claude; the session is swapped). A Build run's terminal is
 * refused without `force`: Build tracks it by id, and its settings belong to its profile.
 */
async function control(session: Json | null, body: Json, d: Deps): Promise<{ status: number; payload: Json }> {
  if (!session) return { status: 404, payload: { error: 'no such session' } };
  const h = harnessFor(String(session.kind));
  if (!h) return { status: 400, payload: { error: 'core-four control is for claude and opencode sessions' } };
  const { compact, restart, force, ...rest } = body && typeof body === 'object' ? body : ({} as Json);
  if (isBuild(session) && force !== true) return { status: 409, payload: { error: 'this is a Build run: change its profile instead (or send force)' } };
  const parsed = changeLib.parseChange(rest, { stack: stackLib.loadStack(), harness: h.kind });
  if (parsed.error) return { status: 400, payload: { error: parsed.error } };
  const change: Change = parsed.change;
  const asked = [...changeLib.fieldsOf(change), ...(compact ? ['compact'] : [])];
  const unsupported = asked.filter((f) => (h.controls as Json)[f] === 'unsupported');
  if (unsupported.length) return { status: 400, payload: { error: `${h.kind} does not support ${unsupported.join(', ')}` } };
  const actions: Json = {};
  if (compact === true || (typeof compact === 'string' && compact.trim())) actions.compact = compact;
  if (restart === true) actions.restart = true;
  const r = await h.apply(session, change, actions);
  if (r.state !== undefined) d.archive.patch(session.id, { coreFourChange: session.coreFourChange || null });
  if (r.error) return { status: r.status || 400, payload: { error: r.error, done: r.done } };
  if (r.restart) {
    const s2 = await restartSession(session, r.restart, d);
    return { status: 201, payload: { ...s2.info(), ok: true, done: r.done, replaced: session.id, command: r.restart.command } };
  }
  return { status: 200, payload: { ok: true, done: r.done, change: h.current(session), view: await view(session) } };
}

/**
 * What a proxied call cannot say about itself, from its session (capture.ts annotate): the agent and the
 * prompt mode of the Change in force (an own system prompt replaces the harness's: `override`; an appended
 * one: `append`). A session with no harness adds nothing.
 */
function callContext(session: Json): Json {
  const h = harnessFor(String(session.kind), { view: true });
  if (!h) return {};
  const c = h.current(session);
  return { agent: c.agent || null, prompt_mode: c.systemPrompt ? 'override' : c.appendPrompt ? 'append' : 'default' };
}

type Find = (id: string) => Json | null;

/** Serve /cf/<id>/<upstream>/…: the capture proxy. False when the path is not one. Only a live session's calls are recorded. */
function handleProxy(req: any, res: any, pathname: string, search: string, find: Find): boolean {
  return proxy.handleProxy(req, res, pathname, search, (id: string) => {
    const s = find(id);
    return s ? callContext(s) : null;
  });
}

const MCP_PATH = /^\/cf\/([A-Za-z0-9_-]{1,64})\/mcp\/?$/;

/** Serve /cf/<id>/mcp: the core_four tool of a live agent session (mcp.ts). False when the path is not one. */
function handleMcp(req: any, res: any, pathname: string, find: Find): boolean {
  const m = MCP_PATH.exec(pathname);
  if (!m) return false;
  const session = find(m[1] as string);
  if (!session || !harnessFor(String(session.kind), { view: true })) {
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'no such live session' } }));
    return true;
  }
  mcp.serve(req, res, { cwd: String(session.cwd || ''), dump: () => dumpSession(session) });
  return true;
}

/** POST /cf/<id>/_record: a plugin's record of one model call, or of one skill it loaded ({skill: {call, name}}). False when the session's harness takes none. */
async function record(session: Json, rec: Json): Promise<boolean> {
  const h = harnessFor(String(session.kind));
  if (!h || !h.record) return false;
  // A skill the agent loaded (the plugin's tool.execute.before), not a model call.
  if (rec && rec.skill) return capture.recordSkill(String(session.id), rec.skill);
  await h.record(session, rec);
  return true;
}

/** GET /cf/<id>/_steer: the Change in force, as the opencode plugin reads it. */
function steer(session: Json | null): Json {
  const h = session ? harnessFor(String(session.kind)) : null;
  return h && session ? opencode.pluginSteer(h.current(session)) : {};
}

/**
 * GET /api/model-stack[?session=<id>]: the tiers with price and context (from a running opencode session's
 * registry when there is one) and the equivalents; with an opencode session, every model it can switch to and
 * its agents.
 */
async function modelStack(sessions: Map<string, Json>, sid: string | null): Promise<Json> {
  const pick = sid ? sessions.get(sid) || null : null;
  const own = opencode.portOf(pick);
  const port = own || [...sessions.values()].map((s) => opencode.portOf(s)).find(Boolean) || null;
  const stack = await stackFor(port);
  if (own) {
    const reg: Map<string, Json> = await opencode.registry(own).catch(() => new Map());
    stack.models = [...reg.values()].map((m: Json) => ({ model: `${m.provider}/${m.id}`, name: m.name, cost_in: m.cost?.input ?? null, cost_out: m.cost?.output ?? null, context: m.limit?.context ?? null, variants: m.variants }));
    stack.agents = await opencode.agents(own).catch(() => []);
  }
  stack.registry = port ? 'opencode' : 'none (no opencode session running: opencode tiers show no price)';
  return stack;
}

module.exports = {
  harnessFor, spawn, view, summary, skillsInvoked, control, restartSession, record, steer, dumpSession, dumpClosed, modelStack, stackFor, callContext, handleProxy, handleMcp,
  // capture, for sessiond
  withReportedCost, setPort: capture.setPort, enabled: capture.enabled, captureView: capture.captureView, variantDetail: capture.variantDetail,
};
