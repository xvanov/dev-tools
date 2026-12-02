'use strict';

// The Loop, run (PLAN.md D38; the pure rules are src/build/loop.ts). Code, not a model, decides whether a Build
// agent's work is done:
//
//   reportDone(run, report)   `pa run done` with a structured report: the run goes to `verifying`
//   sweep()                   the worker's 15 s build-runs pass: each verifying run's checks, one step at a time
//                               claims   the report against the worktree: committed, pushed, the PR is the
//                                        branch's, listed files are in the diff, cited paths and the report exist
//                               tests    (code) the repo's tests in the worktree, in the background (timeout
//                                        PA_LOOP_TESTS_TIMEOUT_MIN, default 20); a failing full suite is run once
//                                        more at the start commit: failing there too is `preexisting`, not blamed
//                               CI       (code) GitHub's checks on the pushed commit, polled every
//                                        PA_LOOP_CI_POLL_S (60) through merge.ciGate, given up after
//                                        PA_LOOP_CI_LIMIT_MIN (45; a timeout goes to the owner, not to a retry)
//                             then: pass → done; fail → a fresh attempt (retry) or, after the last, hand back
//   retry(run)                kills the old session, ends the attempt `failed`, starts a NEW agent (build.start with
//                             continueFrom) on the same worktree and branch with the handover in its prompt
//   handBack(run)             ends it `failed`, an urgent notice with each attempt's story; Needs you lists it a day
//   blocked(run, need)        `pa run blocked`: state blocked (off the wall-clock cap), a "needs you" notice, an
//                             open build_msg of kind `blocked` the board, the chat and `pa run reply` answer
//   resume(run, answer)       the answer: typed into the session when it is still open, else a fresh attempt
//                             with the question and the answer in its handover
//
// Each attempt is its own build_run row (loop_id = the first attempt's id, attempt, prev_run_id) with its own
// cost and time caps; the Loop's view adds them up. `deps` are the seams the tests replace.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { config } = require('../config.ts');
const { logger } = require('../log.ts');

const log = logger('build-loop');
const repo = () => require('../repo').buildRuns;
const L = () => require('./loop.ts');
const B = () => require('./index.ts');

const envNum = (k: string, d: number): number => (Number(process.env[k]) > 0 ? Number(process.env[k]) : d);
const TESTS_TIMEOUT_MS = () => envNum('PA_LOOP_TESTS_TIMEOUT_MIN', 20) * 60_000;
const CI_LIMIT_MS = () => envNum('PA_LOOP_CI_LIMIT_MIN', 45) * 60_000;
const CI_POLL_MS = () => envNum('PA_LOOP_CI_POLL_S', 60) * 1000;
const CI_SETTLE_MS = () => (process.env.PA_LOOP_CI_SETTLE_S != null && Number(process.env.PA_LOOP_CI_SETTLE_S) >= 0 ? Number(process.env.PA_LOOP_CI_SETTLE_S) * 1000 : 3 * 60_000);
const CI_MAX_ERRORS = 5;
/** The error a blocked attempt ends with when a fresh one continues it (loop.ts counts these). */
const BLOCKED_CONTINUED = 'blocked: continued by a fresh attempt with your answer';

interface Proc { code: number | null; out: string; err: string; timedOut: boolean }
interface Deps {
  git: (cwd: string, args: string[]) => Promise<string>;
  gh: (args: string[], cwd?: string) => Promise<string>;
  runTests: (o: { cwd: string; command: string; timeoutMs: number; env: Record<string, string | undefined> }) => Promise<Proc>;
  commitChecks: (slug: string, sha: string) => Promise<Json>;
  slugOf: (dir: string) => Promise<string>;
  ciLog: (slug: string, sha: string) => Promise<string | null>;
  sessions: () => Promise<Json[]>;
  say: (session: string, text: string) => Promise<unknown>;
  kill: (session: string) => Promise<unknown>;
  start: (o: Json) => Promise<Row>;
  notify: (n: Json) => Promise<unknown>;
  setting: () => Promise<Json | null>;
  now: () => number;
}

const run = (cmd: string, args: string[], cwd: string | undefined, timeout = 120_000): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err: Error | null, out: string, errOut: string) =>
      err ? reject(Object.assign(new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${(String(errOut || '') || err.message).trim().slice(0, 300)}`), { stdout: String(out || '') })) : resolve(String(out)));
  });

/** The environment a gate's tests run in: no PA_/JARVIS_ settings (a test must never reach the live store), no git hook variables, no secrets. */
function testEnv(base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(PA_|JARVIS_|GIT_)/.test(k) || /(TOKEN|SECRET|PASSWORD|_KEY$|APIKEY|CREDENTIAL)/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function defaults(): Deps {
  const merge = () => require('../dispatch/merge.ts');
  const termhub = () => require('../dispatch/termhub.ts');
  return {
    git: (cwd, args) => run('git', args, cwd),
    gh: (args, cwd) => run(config.github?.bin || 'gh', args, cwd, 60_000),
    runTests: (o) => require('../eval/buildEval.ts').runProcess(o.command, [], { cwd: o.cwd, env: o.env, timeoutMs: o.timeoutMs, shell: true }),
    commitChecks: (slug, sha) => merge().commitChecks(slug, sha),
    slugOf: (dir) => merge().slugOf(dir),
    ciLog: async (slug, sha) => {
      const gh = (args: string[]) => run(config.github?.bin || 'gh', args, undefined, 60_000);
      const runs = JSON.parse((await gh(['run', 'list', '--repo', slug, '--commit', sha, '--json', 'databaseId,conclusion,name', '--limit', '20'])) || '[]');
      const failed = (runs as Json[]).filter((r) => ['failure', 'timed_out', 'cancelled', 'startup_failure'].includes(String(r.conclusion)));
      const parts: string[] = [];
      for (const r of failed.slice(0, 2)) {
        const out = await gh(['run', 'view', String(r.databaseId), '--repo', slug, '--log-failed']).catch((e: Error & { stdout?: string }) => e.stdout || '');
        parts.push(`== ${r.name} ==\n${L().tail(out, 80, 6000)}`);
      }
      return parts.length ? parts.join('\n') : null;
    },
    sessions: () => termhub().listSessions(),
    say: (session, text) => termhub().say(session, text, { submit: true }),
    kill: (session) => termhub().killSession(session),
    start: (o) => B().start(o),
    notify: (n) => require('../notify/notify.ts').notify(n),
    setting: async () => (await require('../repo').system.setting('build.loop').catch(() => null))?.value || null,
    now: () => Date.now(),
  };
}

let deps: Deps = defaults();
/** For tests: replace some seams; `reset` puts the real ones back. */
function setDeps(d: Partial<Deps> | null): void { deps = d ? { ...defaults(), ...d } : defaults(); }

const iso = (): string => new Date(deps.now()).toISOString();

// One gate write at a time per run: the sweep and a finishing test run both read-modify-write gate_result.
const locks = new Map<string, Promise<unknown>>();
function locked<T>(id: number | string, fn: () => Promise<T>): Promise<T> {
  const k = String(id);
  const prev = locks.get(k) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(k, next);
  void next.catch(() => {}).then(() => { if (locks.get(k) === next) locks.delete(k); });
  return next;
}
const inflight = new Set<string>();

/** The time spent parked (blocked, or an ask) comes off the wall-clock cap: the patch that closes a wait. */
function closeWait(r: Row): Row {
  if (!r.waiting_since) return {};
  const since = Date.parse(String(r.waiting_since));
  return { waiting_since: null, ...(Number.isFinite(since) ? { waiting_ms: Number(r.waiting_ms || 0) + Math.max(0, deps.now() - since) } : {}) };
}

async function liveRun(id: number | string): Promise<Row> {
  const r: Row | null = await repo().byId(id);
  if (!r) throw Object.assign(new Error(`no run #${id}`), { status: 404 });
  if (!L().LIVE.includes(String(r.state))) throw new Error(`run #${id} is already ${r.state}`);
  return r;
}

// ------------------------------------------------------------ agent verbs ----

/** `pa run done` with a structured report (already parsed): the run goes to `verifying`; the sweep checks it. */
async function reportDone(id: number | string, rep: Json): Promise<Row> {
  const r = await liveRun(id);
  const s = L().gateSettings(r);
  const hasRepo = Boolean(r.repo_path && r.worktree_path);
  const g = L().planGate({ report: rep, gate: s.gate, hasRepo, tests: null, now: iso() });
  await repo().addMsg({ runId: id, dir: 'agent', kind: 'done', body: `${L().resultLine(rep)}${rep.kind ? `\n(${rep.kind}${rep.no_gate_reason ? `: ${rep.no_gate_reason}` : ''})` : ''}`.slice(0, 4000) });
  await repo().update(id, { state: 'verifying', result: L().resultLine(rep), done_report: JSON.stringify(rep), gate_result: JSON.stringify(g), ...closeWait(r) });
  await B().settleNotices(id);
  return repo().byId(id);
}

/** `pa run blocked "<what I need>"`: the agent cannot go on without the owner. It should stop and end its turn. */
async function blocked(id: number | string, need: unknown): Promise<Row> {
  const text = String(need ?? '').trim().slice(0, 4000);
  if (!text) throw new Error('say what you need from the owner: pa run blocked "<the credential, decision, access or information>"');
  const r = await liveRun(id);
  const msg = await repo().addMsg({ runId: id, dir: 'agent', kind: 'blocked', body: text });
  await repo().update(id, { state: 'blocked', ...(r.waiting_since ? {} : { waiting_since: iso() }) });
  const N = require('../notify/notify.ts');
  await deps.notify({
    kind: 'info', priority: 'normal', title: `Build agent #${id} is blocked: it needs you`,
    body: `${String(r.task).slice(0, 100)}\n\n${text.slice(0, 700)}\n\nAnswer on the Build board, or: pa run reply ${id} "…" (or tell Jarvis). The work resumes with your answer.`,
    url: N.dashboardUrl('') + 'factory', dedupeKey: `build-ask:${msg.id}`,
  }).catch((err: Error) => log.warn('could not announce the blocker', { run: id, message: err.message }));
  return repo().byId(id);
}

/**
 * The owner answered a blocker (messages.reply stored it). The same session when it is still open (the answer is
 * typed in), else a fresh attempt with the question and the answer in its handover.
 */
async function resume(id: number | string, answer: string, need: string | null = null): Promise<Row> {
  const r: Row | null = await repo().byId(id);
  if (!r || r.state !== 'blocked') return r as Row;
  const alive = r.session_id ? (await deps.sessions().catch(() => [])).some((s: Json) => String(s.id) === String(r.session_id)) : false;
  if (alive) {
    const text = `The owner answered what you were blocked on: ${answer}\nCarry on with the task from where you stopped, then report with \`pa run done\` as before.`;
    await deps.say(String(r.session_id), text);
    await repo().addMsg({ runId: id, dir: 'jarvis', kind: 'send', body: text.slice(0, 4000) });
    await repo().update(id, { state: 'running', ...closeWait(r) });
    return repo().byId(id);
  }
  await B().finish(id, 'stopped', { error: BLOCKED_CONTINUED });
  const chain: Row[] = await chainOf(await repo().byId(id));
  const s = L().gateSettings(chain[0] as Row);
  const blockedSoFar = chain.filter((x) => x.state === 'stopped' && String(x.error || '').startsWith('blocked')).length;
  const text = L().handover({ task: String(r.task), attempt: Number(r.attempt || 1) + 1, attempts: s.retries + 1 + blockedSoFar, chain, why: 'blocked', answer, blockedOn: need, diffStat: await diffStat(r) });
  const next = await continueWith(r, text);
  await repo().update(id, { error: `${BLOCKED_CONTINUED}: run #${next.id}` });
  return next;
}

// ---------------------------------------------------------------- helpers ----

async function chainOf(r: Row): Promise<Row[]> {
  return repo().loopChain(r.loop_id || r.id);
}

async function diffStat(r: Row): Promise<string | null> {
  const cwd = String(r.worktree_path || '');
  if (!cwd || !r.base_sha || !fs.existsSync(cwd)) return null;
  return (await deps.git(cwd, ['diff', '--stat', String(r.base_sha), 'HEAD']).catch(() => '')).trim() || null;
}

/** Starts the next attempt of `r`'s Loop: the same task, card, profile, model and caps, in the same worktree. */
async function continueWith(r: Row, handoverText: string): Promise<Row> {
  return deps.start({
    commitmentId: r.commitment_id || null, task: String(r.task), model: r.model, profile: r.profile || null, effort: r.effort || null,
    costCapUsd: Number(r.cost_cap_usd) || null, wallCapMin: Number(r.wall_cap_min) || null, idleAfterS: Number(r.idle_after_s) || null,
    origin: r.origin || null, continueFrom: { run: r, handover: handoverText },
  });
}

async function saveGate(id: number | string, mutate: (g: Json, r: Row) => void): Promise<Json | null> {
  return locked(id, async () => {
    const r: Row | null = await repo().byId(id);
    const g = r ? L().parse(r.gate_result) : null;
    if (!r || !g) return null;
    mutate(g, r);
    await repo().update(id, { gate_result: JSON.stringify(g) });
    return g;
  });
}

const exists = (p: string): boolean => { try { return fs.existsSync(p); } catch { return false; } };

/** Every claim of the report the worktree can confirm or refute. Sets ci.sha (the pushed head) for a code task. */
async function checkClaims(r: Row, rep: Json, g: Json): Promise<{ claims: Json[]; sha: string | null; notes: string[] }> {
  const claims: Json[] = [];
  const notes: string[] = [];
  const cwd = String(r.worktree_path || r.cwd || '');
  const add = (check: string, ok: boolean, detail: string) => claims.push({ check, ok, detail });
  let sha: string | null = null;
  const isRepo = Boolean(r.repo_path && r.worktree_path);
  if (rep.kind === 'code' && isRepo) {
    if (!exists(cwd)) {
      add('worktree', false, `the run's worktree ${cwd} is gone`);
      return { claims, sha, notes };
    }
    const dirty = (await deps.git(cwd, ['status', '--porcelain', '--untracked-files=no']).catch(() => '')).trim();
    add('committed', !dirty, dirty ? `uncommitted changes: ${dirty.split('\n').map((l) => l.slice(3)).slice(0, 10).join(', ')}` : 'no uncommitted changes');
    const head = (await deps.git(cwd, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    const base = String(r.base_sha || '');
    let changed: string[] = [];
    if (base) {
      const ahead = Number((await deps.git(cwd, ['rev-list', '--count', `${base}..HEAD`]).catch(() => '0')).trim()) || 0;
      add('commits', ahead > 0, ahead > 0 ? `${ahead} commit(s) on the branch` : 'no commits on the branch since the run started');
      changed = (await deps.git(cwd, ['diff', '--name-only', base, 'HEAD']).catch(() => '')).split('\n').map((x) => x.trim()).filter(Boolean);
    }
    const branch = String(r.branch || '');
    if (rep.branch && branch && rep.branch !== branch) add('branch', false, `the report names branch ${rep.branch}, but the run works on ${branch}`);
    if (branch) {
      const remote = (await deps.git(cwd, ['ls-remote', 'origin', `refs/heads/${branch}`]).catch(() => '')).trim().split(/\s+/)[0] || '';
      if (!remote) add('pushed', false, `branch ${branch} is not on origin: push it (git push -u origin HEAD)`);
      else if (head && remote !== head) add('pushed', false, `origin has ${remote.slice(0, 12)} but the worktree is at ${head.slice(0, 12)}: push the last commits`);
      else { add('pushed', true, `origin/${branch} is at ${head.slice(0, 12)}`); sha = remote; }
    }
    if (rep.pr) {
      const pr = await deps.gh(['pr', 'view', rep.pr, '--json', 'headRefName,headRefOid,state,url']).then((o) => JSON.parse(o || 'null')).catch((e: Error) => ({ error: e.message }));
      if (!pr || pr.error) add('pr', false, `could not open the PR ${rep.pr}: ${pr?.error || 'not found'}`);
      else if (branch && pr.headRefName !== branch) add('pr', false, `the PR's branch is ${pr.headRefName}, not this run's ${branch}`);
      else if (String(pr.state).toUpperCase() === 'CLOSED') add('pr', false, 'the PR is closed');
      else add('pr', true, `${pr.url || rep.pr} (${String(pr.state).toLowerCase()})`);
    } else notes.push('the report names no PR');
    if (rep.commit) {
      const ok = await deps.git(cwd, ['merge-base', '--is-ancestor', rep.commit, 'HEAD']).then(() => true).catch(() => false);
      add('commit', ok, ok ? `${rep.commit} is on the branch` : `commit ${rep.commit} is not on the branch`);
    }
    if (rep.files?.length && base) {
      const norm = (f: string) => f.replace(/\\/g, '/').replace(/^\.\//, '');
      const missing = rep.files.map(norm).filter((f: string) => !changed.includes(f));
      add('files', !missing.length, missing.length ? `listed but not changed on the branch: ${missing.slice(0, 10).join(', ')}` : `${rep.files.length} listed file(s) are in the diff`);
      const unlisted = changed.filter((f) => !rep.files.map(norm).includes(f));
      if (unlisted.length) notes.push(`changed but not listed: ${unlisted.slice(0, 10).join(', ')}${unlisted.length > 10 ? ` (+${unlisted.length - 10})` : ''}`);
    }
    if (g.mode === 'code' && !g.tests.planned) {
      const setting = await deps.setting().catch(() => null);
      const pkgTest = (dir: string): string | null => {
        try { return JSON.parse(fs.readFileSync(path.join(cwd, dir, 'package.json'), 'utf8'))?.scripts?.test || null; } catch { return null; }
      };
      g.tests.commands = L().testPlan({ repoPath: String(r.repo_path), changed, setting, base: base || null, pkgTest });
      g.tests.planned = true;
      if (!g.tests.commands.length) { g.tests.state = 'none'; g.tests.note = 'no test command for what changed (the build.loop setting can name one)'; }
    }
  }
  const resolve = (p: string): string => (path.isAbsolute(p) ? p : path.join(cwd, p));
  if (rep.report) {
    const reportsDir = path.join(config.dataDir, 'build-reports', `run-${r.id}`);
    const ok = [resolve(rep.report), path.join(reportsDir, path.basename(rep.report))].some(exists);
    add('report', ok, ok ? `${rep.report} exists` : `the report file ${rep.report} does not exist`);
  }
  if (rep.citations?.length) {
    const bad = rep.citations.map((c: string) => L().citationPath(c)).filter((p: string | null): p is string => Boolean(p) && !exists(resolve(p as string)) && !(r.repo_path && exists(path.join(String(r.repo_path), p as string))));
    add('citations', !bad.length, bad.length ? `cited paths that do not exist: ${bad.slice(0, 10).join(', ')}` : `${rep.citations.length} cited path(s) exist`);
  }
  return { claims, sha, notes };
}

// ------------------------------------------------------------------ tests ----

/** Links the main checkout's node_modules into a worktree (Build worktrees have none), runs the commands, unlinks. */
async function runTestsIn(r: Row, cwd: string, commands: Array<{ dir: string; command: string }>): Promise<{ state: 'pass' | 'fail' | 'timeout'; tail: string; failed: string | null }> {
  const E = require('../eval/buildEval.ts');
  const links: string[] = r.repo_path && fs.existsSync(String(r.repo_path)) ? E.linkDeps(String(r.repo_path), cwd) : [];
  try {
    let out = '';
    for (const c of commands) {
      const res: Proc = await deps.runTests({ cwd: path.join(cwd, c.dir), command: c.command, timeoutMs: TESTS_TIMEOUT_MS(), env: testEnv() });
      out += `$ (${c.dir}) ${c.command}\n${res.out}${res.err ? `\n${res.err}` : ''}\n`;
      if (res.timedOut) return { state: 'timeout', tail: L().tail(out, 80, 8000), failed: `${c.dir === '.' ? '' : `cd ${c.dir} && `}${c.command}` };
      if (res.code !== 0) return { state: 'fail', tail: L().tail(out, 80, 8000), failed: `${c.dir === '.' ? '' : `cd ${c.dir} && `}${c.command}` };
    }
    return { state: 'pass', tail: L().tail(out, 15, 2000), failed: null };
  } finally {
    for (const l of links) { try { fs.unlinkSync(l); } catch { /* gone */ } }
  }
}

/**
 * A full suite (no changed-files mode) that failed is run once at the start commit, in a throwaway detached
 * worktree: failing there too means the failure was there before the agent (`preexisting`).
 */
async function baselineFails(r: Row, commands: Array<{ dir: string; command: string }>): Promise<boolean> {
  if (!r.base_sha || !r.repo_path || commands.some((c) => /--changed|--since/.test(c.command))) return false;
  const wt = path.join(config.worktreesRoot, `loop-base-${r.id}`);
  try {
    await deps.git(String(r.repo_path), ['worktree', 'add', '--detach', wt, String(r.base_sha)]);
    const res = await runTestsIn(r, wt, commands);
    return res.state !== 'pass';
  } catch (err) {
    log.warn('baseline test run failed to start', { run: r.id, message: (err as Error).message });
    return false;
  } finally {
    await deps.git(String(r.repo_path), ['worktree', 'remove', '--force', '--force', wt]).catch(() => {});
    try { fs.rmSync(wt, { recursive: true, force: true }); } catch { /* gone */ }
  }
}

function launchTests(r: Row, commands: Array<{ dir: string; command: string }>): void {
  const k = String(r.id);
  if (inflight.has(k)) return;
  inflight.add(k);
  const cwd = String(r.worktree_path);
  void (async () => {
    try {
      await saveGate(r.id as number, (g) => { g.tests.state = 'running'; g.tests.started_at = iso(); });
      const res = await runTestsIn(r, cwd, commands);
      let state: string = res.state;
      let note: string | null = null;
      if (res.state === 'fail' && (await baselineFails(r, commands))) { state = 'preexisting'; note = `these tests fail at the start commit ${String(r.base_sha).slice(0, 12)} too: not this run's doing`; }
      await saveGate(r.id as number, (g) => { Object.assign(g.tests, { state, tail: res.tail, failed_command: res.failed, finished_at: iso(), note: note || g.tests.note }); });
    } catch (err) {
      await saveGate(r.id as number, (g) => { Object.assign(g.tests, { state: 'fail', tail: (err as Error).message, finished_at: iso() }); }).catch(() => {});
    } finally {
      inflight.delete(k);
    }
  })();
}

// --------------------------------------------------------------------- CI ----

async function pollCi(r: Row, g: Json, rep: Json): Promise<void> {
  const c = g.ci;
  const now = deps.now();
  if (c.last_poll_at && now - Date.parse(c.last_poll_at) < CI_POLL_MS()) return;
  if (!c.sha) return; // not pushed: the claims say so
  try {
    if (!c.slug) c.slug = (await deps.slugOf(String(r.worktree_path))).trim();
    c.url = L().ciUrl(c.slug, c.sha, rep.pr);
    const checks = await deps.commitChecks(c.slug, c.sha);
    if (!c.first_poll_at) c.first_poll_at = new Date(now).toISOString();
    const M = require('../dispatch/merge.ts');
    const d = M.ciGate({ checks, previous: c.previous, required: { known: true, contexts: [] }, elapsedMs: now - Date.parse(c.first_poll_at), limitMs: CI_LIMIT_MS(), settleMs: CI_SETTLE_MS() });
    c.last_poll_at = new Date(now).toISOString();
    c.previous = { state: checks.state, names: checks.names };
    c.errors = 0;
    if (d.action === 'proceed') {
      c.state = checks.state === 'none' ? 'none' : 'pass';
      c.note = d.note || null;
    } else if (d.action === 'block') {
      if (checks.state === 'fail') {
        c.state = 'fail';
        c.failed = checks.failed;
        c.tail = await deps.ciLog(c.slug, c.sha).catch(() => null);
      } else { c.state = 'error'; c.note = d.reason || 'CI did not finish'; }
    }
  } catch (err) {
    c.errors = Number(c.errors || 0) + 1;
    c.last_poll_at = new Date(now).toISOString();
    c.note = (err as Error).message.slice(0, 300);
    if (c.errors >= CI_MAX_ERRORS) c.state = 'error';
  }
}

// ------------------------------------------------------------------ sweep ----

async function gateMsg(id: number | string, body: string): Promise<void> {
  await repo().addMsg({ runId: id, dir: 'jarvis', kind: 'gate', body: body.slice(0, 4000) }).catch(() => {});
}

/** One step of one verifying run's gate. Returns what happened. */
async function step(id: number | string): Promise<string> {
  const decided = await locked(id, async () => {
    const r: Row | null = await repo().byId(id);
    if (!r || r.state !== 'verifying') return null;
    const g = L().parse(r.gate_result);
    const rep = L().parse(r.done_report);
    if (!g || !rep) return { r, g: null, verdict: 'pass', reasons: [], retryable: true };
    if (g.claims === null) {
      const c = await checkClaims(r, rep, g);
      g.claims = c.claims;
      g.notes = [...(g.notes || []), ...c.notes];
      g.ci.sha = c.sha;
    }
    if (g.mode === 'code') {
      if (g.ci.state === 'pending') await pollCi(r, g, rep);
      // A tests run that a restart cut off (marked running, but not running here) is started again.
      const stale = g.tests.state === 'running' && !inflight.has(String(id));
      if (stale) g.tests.state = 'pending';
    }
    const d = L().decide(g);
    g.verdict = d.verdict;
    g.reasons = d.reasons;
    g.retryable = d.retryable;
    if (d.verdict !== 'pending') g.decided_at = iso();
    await repo().update(id, { gate_result: JSON.stringify(g) });
    return { r, g, ...d };
  });
  if (!decided) return 'gone';
  const { r, g } = decided;
  if (g && g.mode === 'code' && g.tests.state === 'pending' && g.tests.planned && g.tests.commands.length && decided.verdict === 'pending') launchTests(r, g.tests.commands);
  const chain = await chainOf(r);
  const s = L().gateSettings(chain[0] as Row);
  const action = L().nextAction({ verdict: decided.verdict, retryable: decided.retryable, retriesUsed: chain.filter((x: Row) => L().failedGate(x)).length, retries: s.retries });
  if (action === 'wait') return 'wait';
  if (action === 'pass') {
    await B().finish(id, 'done', { result: r.result });
    await gateMsg(id, g?.mode === 'code' ? 'checks passed: tests and CI' : `checks passed (${g?.mode === 'skipped' ? `tests/CI skipped: ${g.skipped_reason}` : 'claims'})`);
    return 'pass';
  }
  if (action === 'retry') return retry(r, g, chain, s);
  await handBack(r, g, chain);
  return 'hand-back';
}

/** Ends a failed attempt and starts the next one. A start that fails hands the Loop back. */
async function retry(r: Row, g: Json, chain: Row[], s: { retries: number }): Promise<string> {
  const reasons = (g?.reasons || []).join('; ');
  if (r.session_id) await deps.kill(String(r.session_id)).catch(() => {});
  const stat = await diffStat(r);
  await B().finish(r.id, 'failed', { error: `checks failed: ${reasons}; retrying with a fresh agent` });
  const now: Row[] = await chainOf(r);
  const blockedSoFar = now.filter((x) => x.state === 'stopped' && String(x.error || '').startsWith('blocked')).length;
  const text = L().handover({ task: String(r.task), attempt: Number(r.attempt || 1) + 1, attempts: s.retries + 1 + blockedSoFar, chain: now, why: 'gate', diffStat: stat });
  try {
    const next = await continueWith(r, text);
    await repo().update(r.id, { error: `checks failed: ${reasons}; attempt ${Number(r.attempt || 1) + 1} is run #${next.id}` });
    await gateMsg(r.id as number, `checks failed: ${reasons}. A fresh agent continues as run #${next.id}.`);
    log.info('loop retry', { run: r.id, next: next.id, attempt: Number(r.attempt || 1) + 1 });
    return 'retry';
  } catch (err) {
    log.warn('loop retry could not start', { run: r.id, message: (err as Error).message });
    await handBack(await repo().byId(r.id), g, now, `the next attempt could not start: ${(err as Error).message}`);
    return 'hand-back';
  }
}

/** The last attempt failed (or the next could not start): stop, say why, and give it to the owner. */
async function handBack(r: Row, g: Json, chain: Row[], extra: string | null = null): Promise<void> {
  const reasons = [...(g?.reasons || []), ...(extra ? [extra] : [])].join('; ') || 'the checks failed';
  const n = chain.length;
  const why = `handed back to you after ${n} attempt${n === 1 ? '' : 's'}: ${reasons}`;
  if (L().OPEN.includes(String(r.state))) await B().finish(r.id, 'failed', { error: why });
  else await repo().update(r.id, { error: why });
  await gateMsg(r.id as number, why);
  const N = require('../notify/notify.ts');
  const loopId = chain[0]?.id ?? r.id;
  const story = chain.map((x) => L().attemptStory(x.id === r.id ? { ...x, state: 'failed' } : x)).join('\n\n');
  await deps.notify({
    kind: 'info', priority: 'urgent', title: `Build loop #${loopId} needs you: it still fails after ${n} attempt${n === 1 ? '' : 's'}`,
    body: `${String(r.task).slice(0, 100)}\n\nStill failing: ${reasons.slice(0, 500)}\n\n${story.slice(0, 1500)}\n\nLook: pa run status ${r.id} (branch ${r.branch || '-'})`,
    url: N.dashboardUrl('') + 'factory', dedupeKey: `build-loop:${loopId}`,
  }).catch((err: Error) => log.warn('could not raise the hand-back notice', { run: r.id, message: err.message }));
}

/** The worker's pass: every verifying run one step on. Never throws for one run. */
async function sweep(): Promise<{ stepped: number; passed: number; retried: number; handedBack: number }> {
  const rows: Row[] = await repo().list({ open: true, limit: 50 });
  const out = { stepped: 0, passed: 0, retried: 0, handedBack: 0 };
  for (const r of rows) {
    if (r.state !== 'verifying') continue;
    try {
      const a = await step(r.id as number);
      out.stepped++;
      if (a === 'pass') out.passed++;
      else if (a === 'retry') out.retried++;
      else if (a === 'hand-back') out.handedBack++;
    } catch (err) {
      log.warn('loop step failed', { run: r.id, message: (err as Error).message });
    }
  }
  return out;
}

/** The Loop a run belongs to, as loop.loopView shapes it. */
async function view(r: Row): Promise<Json> {
  return L().loopView(await chainOf(r));
}

/** Loops handed back in the last day whose card or Loop has no newer run: they need the owner (Needs you, kind handed-back). */
async function handedBack(sinceMs = 24 * 3600_000): Promise<Json[]> {
  const rows: Row[] = await repo().list({ limit: 100 });
  const out: Json[] = [];
  for (const r of rows) {
    if (r.state !== 'failed' || !String(r.error || '').startsWith('handed back')) continue;
    if (deps.now() - Date.parse(String(r.ended_at || r.updated_at)) > sinceMs) continue;
    const newer = rows.some((x) => Number(x.id) > Number(r.id) && ((r.commitment_id && x.commitment_id === r.commitment_id) || Number(x.loop_id) === Number(r.loop_id || r.id)));
    if (newer) continue;
    out.push({ id: null, run: Number(r.id), task: r.task, kind: 'handed-back', question: String(r.error), branch: r.branch || null, asked_at: r.ended_at || r.updated_at });
  }
  return out;
}

module.exports = { reportDone, blocked, resume, sweep, step, view, handedBack, checkClaims, testEnv, setDeps, BLOCKED_CONTINUED, _inflight: inflight };
