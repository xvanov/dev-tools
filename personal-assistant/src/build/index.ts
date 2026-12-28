'use strict';

// Build, the step after Plan (PLAN.md D30): ONE interactive Claude Code agent
// per task, in a termhub session, on the claude.ai subscription — or, for an
// opencode model or model-stack tier, one opencode agent (D36, src/build/harness.ts). `start`
// composes the brief, makes a git worktree on a new branch when the card names
// a repo, opens the session and types a short prompt that points at the agent
// prompt (src/build/agent-prompt.md, the one file to edit). The agent talks to
// Jarvis with `pa run note|ask|done|blocked` (src/build/messages.ts); the transcript
// tailer (src/build/track.ts) fills in cost, tool calls and subagents. A structured
// `pa run done` is checked by the Loop (src/build/loop.ts, loopRun.ts; PLAN.md D38)
// before the run is done; a failed check continues in a fresh run (`continueFrom`).
//
//   start({commitmentId?, task?, model?, repoPath?, costCapUsd?, wallCapMin?}) → the run
//   stop(id) · get(id) · list() · forCard(id) / setForCard(id, patch) · reconcile()
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { config, env } = require('../config.ts');
const { logger } = require('../log.ts');
const termhub = require('../dispatch/termhub.ts');

const log = logger('build');
const repo = () => require('../repo').buildRuns;
const P = () => require('./profiles.ts');

const MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
/** Aliases Claude Code resolves itself; fable launches by its full id. */
const MODEL_IDS: Record<string, string> = { fable: 'claude-fable-5-2' };
const DEFAULT_MODEL = 'sonnet';
const LIVE = ['starting', 'running', 'waiting', 'idle'];
/** Not ended: LIVE plus the Loop's verifying and blocked (D38). */
const OPEN = [...LIVE, 'verifying', 'blocked'];
const num = (v: unknown, d: number): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const DEFAULTS = () => ({
  model: DEFAULT_MODEL,
  costCapUsd: num(env('PA_BUILD_COST_CAP_USD'), 5),
  wallCapMin: num(env('PA_BUILD_WALL_CAP_MIN'), 120),
  idleAfterS: num(env('PA_BUILD_IDLE_AFTER_S'), 240),
});

const sh = (cwd: string, cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: 120_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err: Error | null, out: string, errOut: string) =>
      err ? reject(new Error(`${cmd} ${args.join(' ')}: ${(errOut || err.message).trim().slice(0, 300)}`)) : resolve(String(out)));
  });

/** Pure: a model name: haiku|sonnet|opus|fable (the full fable id is accepted), an opencode provider/model, or a
 *  tier of termhub's model stack (src/build/harness.ts; a tier is checked against the stack when the run starts). */
function checkModel(m: unknown): string {
  const v = require('./harness.ts').modelName(m);
  if (!v) throw Object.assign(new Error(`model must be ${MODELS.join(', ')}, an opencode provider/model, or a model-stack tier`), { status: 400 });
  return v;
}

/** The answer a dead run's open ask is closed with (reconcile). */
const SESSION_ENDED = '(the agent session ended before this was answered)';

const KEY = (id: number | string): string => `build.card.${id}`;

/** A card's stored build settings: only what was set. */
async function stored(commitmentId: number | string | null | undefined): Promise<Json> {
  if (!commitmentId) return {};
  const row = await require('../repo').system.setting(KEY(commitmentId)).catch(() => null);
  const v = row?.value;
  return v && typeof v === 'object' ? v : {};
}

/** GET: a card's effective settings (its profile's applied under its own overrides), what it overrides, and the options. */
async function forCard(commitmentId: number | string): Promise<Json> {
  const o = await stored(commitmentId);
  if (!config.build.engine) {
    // A goal session (src/dispatch/goal.ts) has two settings; with neither it uses your own defaults.
    const G = require('../dispatch/goal.ts');
    const own = { model: G.MODELS.includes(String(o.model)) ? o.model : null, effort: o.effort || null };
    return { card: Number(commitmentId), settings: own, overrides: Object.fromEntries(Object.entries(own).filter(([, v]) => v)), options: { goal: true, models: G.MODELS, efforts: G.EFFORTS, profiles: [], defaults: {} } };
  }
  const d = DEFAULTS();
  const profiles = await P().list();
  const p = o.profile ? profiles.find((x: Json) => x.name === o.profile) || null : null;
  const r = P().resolve({ card: o, profile: p, defaults: d });
  // A second opinion (BUILD-ENRICHMENT G) is for report tasks: offered only when this card's run would be read-only,
  // and then only the other read-only profiles.
  const report = P().readOnly(r);
  return {
    card: Number(commitmentId),
    settings: { profile: r.profile, model: r.model, effort: r.effort, costCapUsd: r.costCapUsd, wallCapMin: r.wallCapMin, idleAfterS: r.idleAfterS, secondOpinion: o.secondOpinion || null },
    overrides: o,
    options: {
      models: await require('./harness.ts').modelChoices(), efforts: P().EFFORTS, profiles: profiles.map((x: Json) => ({ name: x.name, description: x.description, model: x.model, effort: x.effort })), defaults: d,
      secondOpinion: { eligible: report, profiles: report ? profiles.filter((x: Json) => P().readOnly(x) && x.name !== r.profile).map((x: Json) => ({ name: x.name, description: x.description, model: x.model })) : [] },
    },
  };
}

/** POST: store a card's profile, model, effort and caps (null or '' clears one), then answer as GET. */
async function setForCard(commitmentId: number | string, patch: Json): Promise<Json> {
  await require('../dispatch').resolveTarget({ commitmentId }).catch((e: Error) => { throw Object.assign(e, { status: 404 }); });
  const merged: Json = { ...(await stored(commitmentId)) };
  if ('model' in patch) {
    if (patch.model == null || patch.model === '') delete merged.model;
    else merged.model = checkModel(patch.model);
  }
  if ('profile' in patch) {
    if (patch.profile == null || patch.profile === '') delete merged.profile;
    else merged.profile = (await P().need(String(patch.profile))).name;
  }
  if ('effort' in patch) {
    if (patch.effort == null || patch.effort === '') delete merged.effort;
    else if (!P().EFFORTS.includes(String(patch.effort))) throw Object.assign(new Error(`effort must be ${P().EFFORTS.join(', ')}`), { status: 400 });
    else merged.effort = String(patch.effort);
  }
  for (const k of ['costCapUsd', 'wallCapMin', 'idleAfterS']) {
    if (!(k in patch)) continue;
    if (patch[k] == null || patch[k] === '') delete merged[k];
    else if (!(Number(patch[k]) > 0)) throw Object.assign(new Error(`${k} must be a positive number`), { status: 400 });
    else merged[k] = Number(patch[k]);
  }
  // A second opinion: another read-only profile, only while the card's own run is read-only (D30: coding stays one agent).
  const wants = 'secondOpinion' in patch && patch.secondOpinion != null && patch.secondOpinion !== '' && String(patch.secondOpinion).toLowerCase() !== 'off';
  if ('secondOpinion' in patch && !wants) delete merged.secondOpinion;
  if (wants || merged.secondOpinion) {
    const primary = P().resolve({ card: merged, profile: merged.profile ? await P().get(String(merged.profile)) : null, defaults: DEFAULTS() });
    if (wants) merged.secondOpinion = await require('./secondOpinion.ts').checkSecondOpinion(String(patch.secondOpinion), primary);
    else if (!P().readOnly(primary)) delete merged.secondOpinion; // the card's profile changed to one that writes: the setting no longer applies
  }
  await require('../repo').system.setSetting(KEY(commitmentId), merged);
  return forCard(commitmentId);
}

/** Pure: the agent prompt with its {{placeholders}} filled. */
function renderPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_m: string, k: string) => (k in vars ? String(vars[k]) : ''));
}

/** Pure: Claude Code's project folder for a working directory (every non-alphanumeric becomes -). */
function projectDirName(cwd: string): string {
  // A Windows drive path stays as it is on any OS (path.resolve would prefix a POSIX cwd to it).
  const full = /^[A-Za-z]:/.test(cwd) ? cwd : path.resolve(cwd);
  return full.replace(/[^A-Za-z0-9]/g, '-');
}

/** Where Claude Code writes a session's transcript. */
function transcriptPathFor(cwd: string, claudeSession: string): string {
  return path.join(os.homedir(), '.claude', 'projects', projectDirName(cwd), `${claudeSession}.jsonl`);
}

/** The `pa` command an agent runs: this install's bin/pa.js, absolute. */
function paCommand(): string {
  return `node "${path.join(config.toolDir, 'bin', 'pa.js')}"`;
}

/** The card's own words. No model call: compose cost 10+ s of the start for hints the agent finds with Grep itself. */
function briefContext(target: Json): string {
  const c = target.commitment;
  return [c?.summary, c?.detail].filter(Boolean).join('\n\n').slice(0, 2500);
}

/** The base ref for a new worktree. A `git fetch` is a network round trip: skipped when origin's HEAD ref is
 *  here and the last fetch (FETCH_HEAD) is under two minutes old; otherwise dispatch.worktreeBase fetches. */
async function baseRef(repo: string): Promise<string> {
  try {
    if (Date.now() - fs.statSync(path.join(repo, '.git', 'FETCH_HEAD')).mtimeMs < 120_000) {
      const base = (await sh(repo, 'git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim();
      if (base.startsWith('origin/')) return base;
    }
  } catch { /* fall through to the fetching path */ }
  return require('../dispatch').worktreeBase(repo);
}

/** Startup-context cuts for a build agent: no MCP servers, no skill listing, no user-level hooks/plugins
 *  (the owner's SessionStart hooks, plugin skills and claude.ai connectors were ~45k tokens of the first
 *  turn, re-read from cache on every turn). Project CLAUDE.md and subagents are untouched. Auth is OAuth, not a setting. */
function leanFlags(line: string): string {
  const want: Array<[string, string]> = [['--strict-mcp-config', ''], ['--disable-slash-commands', ''], ['--setting-sources', ' project,local']];
  return want.filter(([f]) => !line.includes(f)).map(([f, v]) => ` ${f}${v}`).join('');
}

/** User settings are not loaded (see leanFlags), so the one-time bypass-permissions confirmation the owner
 *  accepted there would block the session on a prompt: carry just that flag in a small settings file. */
function settingsFlag(runId?: number | string, perms: { allow: string[]; deny: string[] } = { allow: [], deny: [] }, hooks: Json | null = null): string {
  // A profile's tool rules ride in a per-run file (quotes and spaces do not survive the pwsh command line as flags),
  // and so does the secrets guard's PreToolUse hook (D41; --settings holds under --setting-sources project,local and
  // bypass mode: verified with claude 2.1.334).
  const own = perms.allow.length > 0 || perms.deny.length > 0 || Boolean(hooks);
  const file = path.join(config.worktreesRoot, own ? `build-${runId}.settings.json` : 'build-settings.json');
  const settings: Json = { skipDangerousModePermissionPrompt: true };
  if (perms.allow.length || perms.deny.length) settings.permissions = { ...(perms.allow.length ? { allow: perms.allow } : {}), ...(perms.deny.length ? { deny: perms.deny } : {}) };
  if (hooks) settings.hooks = hooks;
  fs.writeFileSync(file, JSON.stringify(settings), 'utf8');
  return ` --settings "${file}"`;
}

/** The MCP servers a profile names, from the `build.mcp` setting ({name: server config}); an unknown name is a 400. */
async function mcpServers(names: string[]): Promise<Json> {
  if (!names.length) return {};
  const row = await require('../repo').system.setting('build.mcp').catch(() => null);
  const known: Json = row?.value && typeof row.value === 'object' ? row.value : {};
  const out: Json = {};
  for (const n of names) {
    if (!known[n]) throw Object.assign(new Error(`MCP server "${n}" is not in the build.mcp setting (known: ${Object.keys(known).join(', ') || 'none'})`), { status: 400 });
    out[n] = known[n];
  }
  return out;
}

/** Writes a profile's subagent definitions into the run's folder, and keeps them out of git: a worktree's
 *  .git is a file, so the exclude list is asked of git (info/exclude is shared by the repo's worktrees; the
 *  path is anchored to .claude/agents so no other work is hidden). */
async function writeSubagents(cwd: string, files: Array<{ path: string; text: string }>, isRepo: boolean): Promise<void> {
  if (!files.length) return;
  for (const f of files) {
    const dest = path.join(cwd, f.path);
    if (fs.existsSync(dest)) continue; // the repo's own agent of that name wins
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.text, 'utf8');
  }
  if (!isRepo) return;
  const rel = (await sh(cwd, 'git', ['rev-parse', '--git-path', 'info/exclude'])).trim();
  const file = path.resolve(cwd, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = have.split(/\r?\n/);
  if (!lines.includes('/.claude/agents/')) fs.appendFileSync(file, `${have && !have.endsWith('\n') ? '\n' : ''}/.claude/agents/\n`);
}

/** The agent prompt's {{secrets}} when the secrets guard is on (D41). */
const SECRETS_NOTE = 'Secret files (`.env`, keys, credential files) are protected: you cannot read them with your tools or print them with shell commands, but programs you run (tests, `npm run`, `node --env-file=.env`, dotenv in app code) still load them. Need a value? Ask with `{{pa}} run ask`; never try to work around the guard.';

/** Pure: what the agent prompt says about the run's place in a tree (D42), the {{tree}} placeholder; {{pa}} is filled after. */
function treeNote(t: { parentRunId: number | null; depth: number }, max: number = require('./tree.ts').MAX_DEPTH()): string {
  const parent = t.parentRunId ? `You are a child run of Build run #${t.parentRunId} (depth ${t.depth} of at most ${max}); when you finish, your \`pa run done\` report goes back to it. ` : '';
  if (t.depth >= max) return `${parent}You cannot start child Build runs (the depth limit): use subagents for parallel work.`;
  return `${parent}For a large task you may split off INDEPENDENT pieces (their own branch, no files shared with yours) as child Build runs: \`{{pa}} run spawn --task "<the whole piece, and what done means>" [--repo <path>] [--profile quick-fix|feature|report|research] [--cost-cap <usd>]\`. Each is a fresh agent with its own worktree, branch and Loop, and it shares your cost cap. Follow them with \`{{pa}} run children\`; wait with \`{{pa}} run wait\` (it returns within 8 minutes: call it again while they work); you are also told in this session when each one ends. Build on or merge their branches yourself. Never split one change into roles (planner, coder, reviewer): one agent per piece. Small or tightly coupled parts: use subagents instead.`;
}

/** Starts a run. What it made is undone when the session does not open. */
async function start(o: { commitmentId?: number | string | null; task?: string | null; model?: string | null; profile?: string | null; effort?: string | null; repoPath?: string | null; costCapUsd?: number | null; wallCapMin?: number | null; idleAfterS?: number | null; origin?: string | null; secondOpinion?: string | null; sibling?: boolean; gate?: string | null; retries?: number | null; continueFrom?: { run: Row; handover: string } | null; parentRunId?: number | string | null }): Promise<Row> {
  if (!config.build.engine) throw Object.assign(new Error('the Build engine is retired: Do and `pa do` open a Claude session with a goal (PA_BUILD_ENGINE=1 brings the engine back)'), { status: 409 });
  const dispatch = require('../dispatch');
  const commitmentId = o.commitmentId || null;
  // The Loop's next attempt (D38, src/build/loopRun.ts): the same worktree and branch, the handover in its prompt.
  const prev: Row | null = o.continueFrom?.run || null;
  // A second opinion's run B (src/build/secondOpinion.ts): it ignores the card's own settings, which would make it the same agent as A.
  const sibling = o.sibling === true;
  const card = sibling ? {} : await stored(commitmentId);
  const d = DEFAULTS();
  // A child of another Build run (D42, src/build/tree.ts): a continuation keeps its attempt's place in the tree.
  const parentRow: Row | null = prev ? null : o.parentRunId ? await repo().byId(o.parentRunId) : null;
  if (o.parentRunId && !prev && !parentRow) throw Object.assign(new Error(`no run #${o.parentRunId} to start a child of`), { status: 404 });
  // Per field: this call > the card's stored settings > the profile (this call's, else the card's; a child's, else its parent's) > the defaults.
  let profile = o.profile ? await P().need(String(o.profile)) : parentRow?.profile ? await P().get(String(parentRow.profile)) : null;
  if (!profile && card.profile) {
    profile = await P().get(String(card.profile));
    if (!profile) log.warn('the card names a profile that no longer exists; using the defaults', { card: commitmentId, profile: card.profile });
  }
  if (o.effort && !P().EFFORTS.includes(String(o.effort))) throw Object.assign(new Error(`effort must be ${P().EFFORTS.join(', ')}`), { status: 400 });
  const r = P().resolve({ explicit: { model: o.model, effort: o.effort, costCapUsd: o.costCapUsd, wallCapMin: o.wallCapMin, idleAfterS: o.idleAfterS, gate: prev ? prev.loop_gate : o.gate, retries: prev ? prev.loop_retries : o.retries }, card, profile, defaults: d });
  // The harness (src/build/harness.ts): Claude Code for a Claude model, opencode for a provider/model or an opencode tier.
  const H = require('./harness.ts');
  const resolved = await H.resolveModel(checkModel(r.model));
  const model: string = resolved.model;
  let costCapUsd = num(r.costCapUsd, d.costCapUsd);
  // The tree (D42): depth and open-children limits, and the child's cap out of what the tree has left.
  let tree: { parentRunId: number | null; rootRunId: number | null; depth: number } = prev
    ? { parentRunId: prev.parent_run_id ? Number(prev.parent_run_id) : null, rootRunId: prev.root_run_id ? Number(prev.root_run_id) : null, depth: Number(prev.depth || 0) }
    : { parentRunId: null, rootRunId: null, depth: 0 };
  if (parentRow) {
    // A read-only run's children are read-only too, and a guarded run's children are guarded: a child is no way around its parent's limits.
    if (P().readOnly({ permissionMode: parentRow.permission_mode }) && !P().readOnly(r)) throw Object.assign(new Error(`run #${parentRow.id} is read-only (${parentRow.permission_mode}): its children must be read-only too (a read-only profile such as research or report)`), { status: 400 });
    const t = await require('./tree.ts').prepareChild(parentRow.id, costCapUsd);
    tree = { parentRunId: t.parentRunId, rootRunId: t.rootRunId, depth: t.depth };
    costCapUsd = t.costCapUsd;
  }
  const guardFrom: Row | null = prev || parentRow;
  if (guardFrom && String(guardFrom.secret_guard || 'on') !== 'off') r.secretGuard = true;
  const wallCapMin = num(r.wallCapMin, d.wallCapMin);
  const idleAfterS = Math.min(21600, Math.max(30, num(r.idleAfterS, d.idleAfterS)));
  // A second opinion (BUILD-ENRICHMENT G): this call's `secondOpinion` (a profile name; null or 'off' = none), else the card's
  // stored one, but only for a run nobody else started (a routine's origin) and only for a read-only task.
  if (!sibling && !o.origin && !prev) {
    const explicit = o.secondOpinion !== undefined;
    const second = explicit ? (o.secondOpinion && String(o.secondOpinion).toLowerCase() !== 'off' ? String(o.secondOpinion) : null) : (card.secondOpinion ? String(card.secondOpinion) : null);
    if (second) {
      if (P().readOnly(r)) return require('./secondOpinion.ts').startPair(o, { second, primary: r });
      if (explicit) throw Object.assign(new Error('a second opinion is for research and report tasks (a read-only profile such as research); coding tasks stay one agent'), { status: 400 });
      log.warn('the card asks for a second opinion but its task is not read-only: running one agent', { card: commitmentId, profile: r.profile });
    }
  }
  const mcp = await mcpServers(r.tools.mcp);
  if (commitmentId && !sibling) {
    const live = await repo().liveForCommitment(commitmentId);
    if (live) throw new Error(`#${commitmentId} already has run #${live.id} (${live.state}) — open it, or stop it first`);
  }
  let target = await dispatch.resolveTarget({ commitmentId, repoPath: prev ? prev.repo_path || null : o.repoPath || (parentRow && !commitmentId ? parentRow.repo_path || null : null) });
  if (!prev && !target.repoPath && r.repoPath) target = await dispatch.resolveTarget({ commitmentId, repoPath: r.repoPath });
  const task: string | null = o.task || target.commitment?.summary || null;
  if (!task) throw new Error('nothing to do — give a card or a task');
  const wanted: string | null = prev ? (prev.repo_path || null) : target.repoPath || null;
  const isRepo = prev ? Boolean(prev.worktree_path && wanted) : Boolean(wanted && fs.existsSync(path.join(wanted, '.git')));
  if (prev && isRepo && !fs.existsSync(String(prev.worktree_path))) throw new Error(`the worktree of run #${prev.id} (${prev.worktree_path}) is gone: nothing to continue`);

  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (k: string): void => { timings[k] = Date.now() - t0; };
  mark('resolved_ms');
  const run = await repo().insert({
    commitmentId, task, model, repoPath: isRepo ? wanted : null, machine: os.hostname(), costCapUsd, wallCapMin, idleAfterS, profile: r.profile, effort: r.effort, permissionMode: r.permissionMode, origin: o.origin || null,
    loopGate: r.gate, loopRetries: r.retries, loopId: prev ? prev.loop_id || prev.id : null, attempt: prev ? Number(prev.attempt || 1) + 1 : 1, prevRunId: prev ? prev.id : null,
    parentRunId: tree.parentRunId, rootRunId: tree.rootRunId, depth: tree.depth,
  });
  await repo().update(run.id, { secret_guard: r.secretGuard ? 'on' : 'off' });
  const cwd = prev ? String(prev.worktree_path || prev.cwd) : path.join(config.worktreesRoot, `build-${run.id}`);
  let branch: string | null = prev && prev.branch ? String(prev.branch) : null;
  let baseSha: string | null = prev && prev.base_sha ? String(prev.base_sha) : null;
  let sessionId: string | null = null;
  try {
    fs.mkdirSync(config.worktreesRoot, { recursive: true });
    if (prev) {
      fs.mkdirSync(cwd, { recursive: true });
    } else if (isRepo) {
      branch = `jarvis/${run.id}-${dispatch.slug(task)}`;
      const base = await baseRef(wanted as string);
      mark('base_ref_ms');
      await sh(wanted as string, 'git', ['worktree', 'add', '--no-track', '-b', branch, cwd, base]);
      // The commit the run starts from: `pa eval build` replays the task from it (BUILD-ENRICHMENT F).
      baseSha = (await sh(cwd, 'git', ['rev-parse', 'HEAD']).catch(() => '')).trim() || null;
      mark('worktree_ms');
    } else {
      fs.mkdirSync(cwd, { recursive: true });
    }
    const where = prev
      ? (isRepo ? `The git worktree of \`${wanted}\` the earlier attempt used, on its branch \`${branch}\`, with its commits. Your current directory is that worktree.` : `The folder the earlier attempt used (${cwd}), with what it left there.`)
      : isRepo
        ? `A fresh git worktree of \`${wanted}\` on the new branch \`${branch}\`. Your current directory is that worktree.`
        : `An empty scratch folder (${cwd}). ${wanted ? `The card names the repo \`${wanted}\`, which is not a checkout here.` : 'No repository is involved unless the task says otherwise.'}`;
    const reportsDir = path.join(config.dataDir, 'build-reports', `run-${run.id}`).replace(/\\/g, '/');
    const prompt = renderPrompt(fs.readFileSync(path.join(config.toolDir, 'src', 'build', 'agent-prompt.md'), 'utf8'), {
      run_id: String(run.id), task, context: briefContext(target), where, pa: paCommand(), reports_dir: reportsDir,
      handover: o.continueFrom?.handover ? `${o.continueFrom.handover.trim()}\n` : '',
      closes_on: require('./loop.ts').closesOn({ loop_gate: r.gate, loop_retries: r.retries, origin: o.origin || null }),
      tree: renderPrompt(treeNote(tree), { pa: paCommand() }),
      secrets: r.secretGuard ? renderPrompt(SECRETS_NOTE, { pa: paCommand() }) : '',
    });
    const vars = { run_id: String(run.id), task, pa: paCommand(), reports_dir: reportsDir };
    const promptPath = path.join(config.worktreesRoot, `build-${run.id}.PROMPT.md`);
    // The profile's text comes after the common prompt, with the same {{placeholders}}.
    fs.writeFileSync(promptPath, r.prompt ? `${prompt.trimEnd()}

${renderPrompt(r.prompt, vars)}
` : prompt, 'utf8');
    let mcpFile: string | null = null;
    if (Object.keys(mcp).length) {
      mcpFile = path.join(config.worktreesRoot, `build-${run.id}.mcp.json`);
      fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: mcp }), 'utf8');
    }
    const crossModel = String(r.subagentModel || '').includes('/') || r.subagents.some((x: Json) => String(x.model || '').includes('/'));
    const extra = P().launchFlags(r, { mcpFile, pa: paCommand(), equivalents: resolved.harness === 'claude' && crossModel ? await H.equivalents() : null });
    if (resolved.harness === 'claude') for (const note of extra.notes) log.warn('build run on Claude Code', { run: run.id, note });
    if (resolved.harness === 'claude') await writeSubagents(cwd, extra.files, isRepo);
    try {
      require('../dispatch/trust.ts').ensureTrusted(config.worktreesRoot);
      require('../dispatch/trust.ts').ensureTrusted(cwd);
    } catch (err) {
      log.warn('could not mark the folders trusted', { message: (err as Error).message });
    }
    mark('prompt_ms');
    let claudeSession: string | null = null;
    let command: string;
    let env: Record<string, string> = { JARVIS_RUN_ID: String(run.id), PA_DISPATCHED_RUN: `build-${run.id}` };
    if (resolved.harness === 'opencode') {
      // opencode (D36): the profile's rules, MCP servers and subagents in its config; effort and output cap as the
      // steer termhub's plugin applies; the session id is opencode's own, found by the run's folder (harness.readRun).
      const oc = H.opencodeConfig(r, { mcp, pa: paCommand(), readOnly: P().readOnly(r), equivalents: await H.equivalents() });
      for (const note of oc.notes) log.warn('build run on opencode', { run: run.id, note });
      const l = H.launch(resolved, { promptPath, config: oc.config, effort: r.effort, variants: resolved.variants });
      command = l.command;
      env = { ...env, ...l.env, ...(r.secretGuard ? { JARVIS_SECRET_GUARD: '1' } : {}) };
    } else {
      claudeSession = crypto.randomUUID();
      const launch = require('../dispatch/agent.ts').dispatchCommand({ agent: 'claude', model: MODEL_IDS[model] || model, prompt: null });
      const line = P().withPermissionMode(launch.command, r.permissionMode);
      // The opening prompt is the command's argument: no waiting for the input box, no typing, no 6 s settle.
      command = `${line}${leanFlags(line)}${extra.flags}${settingsFlag(run.id, extra.permissions, extra.hooks)} --session-id ${claudeSession} "Read ${promptPath} for your full instructions, then do the task it describes."`;
      env = { ...env, ...extra.env };
    }
    const session = await termhub.createSession({
      cwd,
      command,
      title: `jarvis#${run.id} ${task.slice(0, 40)}`,
      env,
      links: { card: commitmentId, external: `build-${run.id}` },
    });
    sessionId = session.id;
    mark('session_ms');
    await repo().update(run.id, {
      state: 'running', session_id: session.id, claude_session: claudeSession, cwd, worktree_path: isRepo ? cwd : null, branch, base_sha: baseSha,
      transcript_path: claudeSession ? transcriptPathFor(cwd, claudeSession) : null,
    });
    if (commitmentId) {
      await require('../ledger').transition({ commitmentId, to: 'dispatched', actor: 'dispatch', reason: `build run #${run.id}`, from: ['open'] })
        .catch((err: Error) => log.warn('card not moved to dispatched', { message: err.message }));
    }
    // Only Claude's folder-trust question can still stop it (ensureTrusted normally pre-empts it): watched in the background.
    if (claudeSession) void termhub.answerTrust(termhub, session.id).catch((err: Error) => log.warn('trust watch failed', { run: run.id, message: err.message }));
    mark('total_ms');
  } catch (err) {
    await repo().update(run.id, { state: 'failed', error: (err as Error).message, ended_at: new Date().toISOString() }).catch(() => {});
    if (sessionId) await termhub.killSession(sessionId).catch(() => {});
    // A continuation's worktree and branch hold the earlier attempts' work: never removed here.
    if (isRepo && wanted && !prev) {
      await sh(wanted, 'git', ['worktree', 'remove', '--force', cwd]).catch(() => {});
      if (branch) await sh(wanted, 'git', ['branch', '-D', branch]).catch(() => {});
    }
    throw err;
  }
  log.info('build run started', { run: run.id, attempt: prev ? Number(prev.attempt || 1) + 1 : 1, continues: prev ? prev.id : null, model, harness: resolved.harness, tier: resolved.tier, profile: r.profile, effort: r.effort, mode: r.permissionMode, repo: isRepo ? wanted : null, branch, ...timings });
  return { ...(await withUrl(await repo().byId(run.id))), timings };
}

/** The run, with the termhub URL of its session. */
async function withUrl(r: Row | null): Promise<Row> {
  if (!r) throw new Error('no such run');
  const url = r.session_id ? await termhub.sessionUrl(r.session_id).catch(() => null) : null;
  return { ...r, url };
}

async function get(id: number | string): Promise<Row | null> {
  const r = await repo().byId(id);
  return r ? withUrl(r) : null;
}

/** Ends a run in `state` (once): stamps the end, keeps the first result. */
async function finish(id: number | string, state: 'done' | 'failed' | 'stopped', { result = null, error = null }: { result?: string | null; error?: string | null } = {}): Promise<Row | null> {
  const r = await repo().byId(id);
  if (!r) return null;
  if (!OPEN.includes(r.state)) return r;
  // A run that ends mid-wait (its asking process died with the session) closes its wait here, so the
  // wait stays off the wall clock and the run does not keep a `waiting_since` forever.
  const since = r.waiting_since ? Date.parse(String(r.waiting_since)) : NaN;
  const waited: Row = r.waiting_since ? { waiting_since: null, ...(Number.isFinite(since) ? { waiting_ms: Number(r.waiting_ms || 0) + Math.max(0, Date.now() - since) } : {}) } : {};
  await repo().update(id, { state, result: result ?? r.result, error, ended_at: new Date().toISOString(), ...waited });
  await settleNotices(id);
  const ended: Row | null = await repo().byId(id);
  // A child's work ended (D42): its parent is told. A Loop attempt that is continued is not an end (tree.finalEnd).
  if (ended?.parent_run_id) void require('./tree.ts').childEnded(ended);
  return ended;
}

/**
 * An ended run's "needs you" and "has gone quiet" notices are no longer true:
 * mark them read, so they leave the feed and the chat's INBOX.md. (They stayed
 * unread, and every later push had the chat re-announce them, 2026-11-10.) A
 * failure notice is raised after this and stays.
 */
async function settleNotices(id: number | string): Promise<void> {
  try {
    const asks = ((await repo().msgs(id)) as Row[]).filter((m) => m.kind === 'ask' || m.kind === 'blocked').map((m) => `build-ask:${m.id}`);
    const n = await require('../repo').notifications.markReadByKeys(asks, [`build-idle:${id}:`]);
    if (n) await require('../notify/chat.ts').writeInbox().catch(() => {});
  } catch (err) {
    log.warn('could not settle the run notices', { run: id, message: (err as Error).message });
  }
}

/**
 * The agent's last word. A structured report (an object: kind, result, pr, files, tested, …; src/build/loop.ts
 * parseReport) goes to the Loop: the run is `verifying` until Jarvis's checks pass, fail into a fresh attempt, or
 * go back to the owner. A bare result line (legacy `pa run done --result "…"`) ends the run done, as before,
 * marked unverified.
 */
async function done(id: number | string, result: string | Json | null): Promise<Row> {
  const r = await repo().byId(id);
  if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
  if (!LIVE.includes(r.state)) throw new Error(`run #${id} is already ${r.state}`);
  const Lp = require('./loop.ts');
  if (result && typeof result === 'object') return require('./loopRun.ts').reportDone(id, Lp.parseReport(result));
  const text = String(result || '').trim() || 'done';
  const rep = Lp.legacyReport(text);
  await repo().addMsg({ runId: id, dir: 'agent', kind: 'done', body: text });
  await repo().update(id, { done_report: JSON.stringify(rep), gate_result: JSON.stringify({ ...Lp.planGate({ report: rep, gate: 'off', hasRepo: false, tests: [], now: new Date().toISOString() }), verdict: 'pass', decided_at: new Date().toISOString() }) });
  await finish(id, 'done', { result: text });
  return repo().byId(id);
}

/** Kills the session and marks the run stopped (the Stop button, a cap, `pa run stop`). */
async function stop(id: number | string, reason = 'stopped by you'): Promise<Row> {
  const r = await repo().byId(id);
  if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
  if (r.session_id) await termhub.killSession(String(r.session_id)).catch((err: Error) => log.warn('kill failed', { run: id, message: err.message }));
  await finish(id, 'stopped', { error: reason });
  // The runs it started stop with it (D42): nobody would read their reports.
  await require('./tree.ts').stopChildren(r, reason).catch((err: Error) => log.warn('could not stop the children', { run: id, message: err.message }));
  return withUrl(await repo().byId(id));
}

/** The same urgent notice `pa run ask` raises, for a run that cannot go on without you. */
async function alarm(run: Row, title: string, why: string, key: string): Promise<void> {
  const N = require('../notify/notify.ts');
  await N.notify({
    kind: 'info', priority: 'urgent', title, body: `${String(run.task).slice(0, 100)}

${why}

Look: pa run status ${run.id}; nudge: pa run send ${run.id} "…"; stop: pa run stop ${run.id} (or ask Jarvis)`,
    url: N.dashboardUrl('') + 'factory', dedupeKey: key,
  }).catch((err: Error) => log.warn('could not raise the notice', { run: run.id, message: err.message }));
}

/** The heartbeat found a running agent silent past its threshold: `idle`, what Jarvis needs to decide (JSON in `activity`), and the notice. It goes back to running by itself when life returns. */
async function markIdle(id: number | string, info: { since: string; idle_s: number; last_tool: string | null; last_line: string | null }): Promise<void> {
  const r = await repo().byId(id);
  if (!r || r.state !== 'running') return;
  await repo().update(id, { state: 'idle', activity: JSON.stringify({ state: 'idle', ...info }) });
  log.warn('build run idle', { run: id, idle_s: info.idle_s });
  const mins = Math.round(info.idle_s / 60);
  await alarm(r, `Build agent #${id} has gone quiet`,
    `Idle for ${mins >= 1 ? `${mins} min` : `${info.idle_s} s`} (limit ${r.idle_after_s} s).
Last tool call: ${info.last_tool || 'none yet'}
Last output: ${info.last_line || '(blank)'}`, `build-idle:${id}:${info.since}`);
}

async function unidle(id: number | string): Promise<void> {
  const r = await repo().byId(id);
  if (r && r.state === 'idle') await repo().update(id, { state: 'running' });
}

/** Change how long a silence makes the run idle (seconds, 30 to 6 h). */
async function setIdle(id: number | string, seconds: unknown): Promise<Row> {
  const n = Math.round(Number(seconds));
  if (!(n >= 30 && n <= 21600)) throw Object.assign(new Error('idle_after_s must be 30 to 21600'), { status: 400 });
  const r = await repo().byId(id);
  if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
  await repo().update(id, { idle_after_s: n });
  return repo().byId(id);
}

/** Removes an ended run's worktree (the branch stays; a PR branch lives on the remote). Junctions in it are
 *  unlinked first and a path too long for git is removed through the \? prefix. */
/** The folder a run owns: its worktree, or the scratch folder under the worktrees root. */
function ownedDir(r: Row): string {
  if (r.worktree_path) return String(r.worktree_path);
  const cwd = String(r.cwd || '');
  const root = path.resolve(config.worktreesRoot).toLowerCase() + path.sep;
  return cwd && path.resolve(cwd).toLowerCase().startsWith(root) && fs.existsSync(cwd) ? cwd : '';
}

async function removeWorktree(r: Row): Promise<boolean> {
  const dir = ownedDir(r);
  if (!dir) return false;
  const repoPath = String(r.repo_path || '');
  if (repoPath && fs.existsSync(dir)) await sh(repoPath, 'git', ['worktree', 'remove', '--force', '--force', dir]).catch(() => {});
  if (fs.existsSync(dir)) {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isSymbolicLink()) fs.unlinkSync(path.join(dir, e.name));
      fs.rmSync(process.platform === 'win32' ? '\\\\?\\' + path.resolve(dir) : dir, { recursive: true, force: true });
    } catch (err) {
      log.warn('worktree not removed', { run: r.id, message: (err as Error).message });
      return false;
    }
  }
  if (repoPath && fs.existsSync(repoPath)) await sh(repoPath, 'git', ['worktree', 'prune']).catch(() => {});
  await repo().update(r.id, { worktree_path: null }).catch(() => {});
  return true;
}

/** Ended runs still holding a worktree: removed once their session is gone, or 15 min after the end (the session is then killed). */
async function sweepWorktrees(ids: Set<string>): Promise<number> {
  const rows: Row[] = await repo().list({ limit: 50 });
  // A Loop's next attempt works in the same folder as the one before it (D38): a folder an open run uses stays.
  const inUse = new Set(((await repo().list({ open: true, limit: 50 })) as Row[]).map((r) => path.resolve(String(r.worktree_path || r.cwd || '')).toLowerCase()));
  let n = 0;
  for (const r of rows) {
    if (OPEN.includes(String(r.state)) || !ownedDir(r)) continue;
    if (inUse.has(path.resolve(ownedDir(r)).toLowerCase())) continue;
    // An attempt the Loop just ended is about to be continued in this folder: give the next one a minute to start.
    if (/^(checks failed|blocked)/.test(String(r.error || '')) && Date.now() - Date.parse(String(r.ended_at || 0)) < 60_000) continue;
    const open = r.session_id && ids.has(String(r.session_id));
    const old = Date.now() - Date.parse(String(r.ended_at || 0)) > 15 * 60_000;
    if (open && !old) continue;
    if (open) await termhub.killSession(r.session_id).catch(() => {});
    if (await removeWorktree(r)) n++;
  }
  return n;
}

/** A live run whose termhub session has gone ended without `pa run done`: failed. */
async function reconcile(known: Json[] | null = null): Promise<{ failed: number }> {
  const live: Row[] = await repo().list({ live: true, limit: 50 });
  let sessions: Json[];
  try {
    sessions = known || (await termhub.listSessions());
  } catch {
    return { failed: 0 };
  }
  const ids = new Set(sessions.map((s) => String(s.id)));
  await sweepWorktrees(ids).catch((err: Error) => log.warn('worktree sweep failed', { message: err.message }));
  let failed = 0;
  for (const r of live) {
    if (r.state === 'starting' || !r.session_id || ids.has(String(r.session_id))) continue;
    const why = 'the session ended without `pa run done`';
    await finish(r.id as number, 'failed', { error: why });
    // The agent that asked is gone, and so is whoever would read the answer: a `waiting` run's open ask
    // would otherwise sit in the decision queue (and the interrupt budget's count) for good.
    for (const a of (await repo().openAsks()) as Row[]) {
      if (String(a.run_id) === String(r.id)) await repo().answer(a.id, SESSION_ENDED);
    }
    await alarm(r, `Build agent #${r.id} failed`, why, `build-fail:${r.id}`);
    failed++;
  }
  return { failed };
}

/** Newest first; `live` here means not ended (working, verifying or blocked). */
async function list(o: { live?: boolean; limit?: number; offset?: number } = {}): Promise<Row[]> {
  const { live, ...rest } = o;
  return repo().list({ ...rest, open: Boolean(live) });
}

module.exports = { treeNote, profiles: P, start, writeSubagents, mcpServers, stop, removeWorktree, sweepWorktrees, markIdle, unidle, setIdle, get, list, finish, done, settleNotices, reconcile, forCard, setForCard, stored, checkModel, MODEL_IDS, renderPrompt, projectDirName, transcriptPathFor, paCommand, MODELS, DEFAULT_MODEL, LIVE, OPEN, DEFAULTS };
