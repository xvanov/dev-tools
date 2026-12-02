'use strict';

// The Loop (PLAN.md D38): the feedback signal that says whether a Build agent did its job or the work must keep
// going. "Goal + test, repeat until green", owned by code, never by a model: when an agent reports done, Jarvis
// checks the work; a failed check starts a FRESH agent on the same branch with a handover (what was tried, what
// failed); after the last retry it stops and hands the work back to the owner. One agent per task still (D30):
// no reviewer agent, no chain of roles, only code checks and fresh attempts.
//
// This file is pure: no repo, no clock, no processes. src/build/loopRun.ts runs it (the worker's 15 s pass).
//
//   parseReport(input)             the agent's structured done report, checked (throws a plain 400 message)
//   gateSettings(run)              {gate: code|off, retries}: what closes this run (its recipe, D38)
//   planGate({report, gate, ...})  the checks this report gets: mode code | skipped (and why)
//   decide(g)                      pending | pass | fail, the reasons, and whether a retry can help
//   nextAction({...})              wait | pass | retry | hand-back
//   handover({...})                the markdown a fresh attempt reads first: the memory of the attempts before it
//   loopView(chain)                the Loop as the board, `pa run status` and the chat show it
//   canMove(from, to)              the run state machine
//   testPlan({...})                which test commands close a code task in this repo
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const MAX_RESULT = 4000;
const MAX_LIST = 200;
const MAX_RETRIES = 2;
const bad = (msg: string): Error => Object.assign(new Error(msg), { status: 400 });

// ------------------------------------------------------------------ states ----

/**
 * A run's states and the moves between them. LIVE: the agent works (starting, running, waiting on an ask,
 * idle). verifying: it reported done and Jarvis checks; blocked: it cannot go on without the owner. Then
 * done (checks passed, skipped with a reason, or a legacy unverified done), failed (a check failed, the
 * session died, the start broke) or stopped (by you, a cap, or a blocked attempt continued by a fresh one).
 */
const STATES = ['starting', 'running', 'waiting', 'idle', 'verifying', 'blocked', 'done', 'failed', 'stopped'];
const LIVE = ['starting', 'running', 'waiting', 'idle'];
const OPEN = [...LIVE, 'verifying', 'blocked'];
const MOVES: Record<string, string[]> = {
  starting: ['running', 'failed', 'stopped'],
  running: ['waiting', 'idle', 'verifying', 'blocked', 'done', 'failed', 'stopped'],
  waiting: ['running', 'verifying', 'blocked', 'done', 'failed', 'stopped'],
  idle: ['running', 'verifying', 'blocked', 'done', 'failed', 'stopped'],
  verifying: ['done', 'failed', 'stopped'],
  blocked: ['running', 'failed', 'stopped'],
};

/** Pure: may a run in `from` move to `to`? */
function canMove(from: string, to: string): boolean {
  return (MOVES[from] || []).includes(to);
}

// ------------------------------------------------------------------ report ----

type Kind = 'code' | 'non-code';
interface Report {
  kind: Kind | null;
  result: string;
  pr: string | null;
  branch: string | null;
  commit: string | null;
  files: string[];
  tested: string | null;
  report: string | null;
  citations: string[];
  no_gate_reason: string | null;
  legacy?: boolean;
}

const KIND_ALIASES: Record<string, Kind> = {
  code: 'code', pr: 'code', 'code-change': 'code',
  'non-code': 'non-code', noncode: 'non-code', 'non_code': 'non-code', report: 'non-code', research: 'non-code', review: 'non-code', admin: 'non-code', other: 'non-code',
};

const text = (v: unknown, max = 1000): string | null => {
  const t = v == null ? '' : String(v).trim();
  return t ? t.slice(0, max) : null;
};
const list = (v: unknown, max = MAX_LIST): string[] => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : v == null ? [] : null;
  if (raw === null) throw bad('a list must be a JSON array of strings (or one comma-separated string)');
  return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))].slice(0, max);
};

/**
 * Pure: the agent's structured done report, checked. Fields (snake or camel case):
 *   kind            code | non-code (aliases: pr; report, research, review, admin, other). The agent's own
 *                   judgment of whether the code rubric (tests + CI) applies at all.
 *   result          one-paragraph summary of the outcome (required)
 *   pr, branch, commit   where the code is (code)
 *   files           the files it changed (code: each must be in the branch's diff)
 *   tested          how it was tested, in its own words
 *   report          a report file it wrote (non-code: must exist)
 *   citations       path or path:line it relies on (each path must exist)
 *   no_gate_reason  required for non-code: why tests and CI do not apply
 */
function parseReport(input: unknown): Report {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('the done report is a JSON object: {"kind":"code","result":"…","pr":"…","files":[…],"tested":"…"}');
  const v = input as Json;
  const pick = (...keys: string[]): unknown => { for (const k of keys) if (v[k] !== undefined) return v[k]; return undefined; };
  const rawKind = text(pick('kind'), 40);
  if (!rawKind) throw bad('say what kind of task it was: kind code (a code change: tests and CI decide) or non-code (research, a report, admin: say why in no_gate_reason)');
  const kind = KIND_ALIASES[rawKind.toLowerCase()];
  if (!kind) throw bad(`kind must be code or non-code, not "${rawKind}"`);
  const result = text(pick('result', 'summary'), MAX_RESULT);
  if (!result) throw bad('give result: what came out of the task, in a few lines');
  const noGate = text(pick('no_gate_reason', 'noGateReason', 'why_no_gate', 'why'), 1000);
  if (kind === 'non-code' && !noGate) throw bad('a non-code report says why tests and CI do not apply: no_gate_reason "…" (for example: "a research report, nothing in the repo changed")');
  const pr = text(pick('pr', 'pr_url', 'prUrl'), 500);
  if (pr && !/^https?:\/\/\S+$/.test(pr)) throw bad(`pr must be the pull request's URL, not "${pr.slice(0, 80)}"`);
  const commit = text(pick('commit', 'sha'), 64);
  if (commit && !/^[0-9a-f]{7,40}$/i.test(commit)) throw bad(`commit must be a commit sha, not "${commit}"`);
  return {
    kind, result, pr, commit,
    branch: text(pick('branch'), 250),
    files: list(pick('files', 'files_changed', 'filesChanged')),
    tested: text(pick('tested', 'how_tested', 'howTested', 'tests'), 2000),
    report: text(pick('report', 'report_path', 'reportPath'), 1000),
    citations: list(pick('citations', 'cites', 'cited')),
    no_gate_reason: kind === 'non-code' ? noGate : null,
  };
}

/** Pure: a bare `pa run done --result "…"`: kept working, but nothing is verified and the board says so. */
function legacyReport(result: string): Report {
  return { kind: null, result: String(result || '').trim().slice(0, MAX_RESULT) || 'done', pr: null, branch: null, commit: null, files: [], tested: null, report: null, citations: [], no_gate_reason: null, legacy: true };
}

/** Pure: the line a run keeps as its `result`: the PR, else the report file, else the summary. */
function resultLine(r: Report): string {
  return r.pr || r.report || r.result;
}

// ------------------------------------------------------------------- gate ----

/** Pure: what closes this run: its recipe's gate (code | off) and its retries (0-2). A second opinion's run is never retried (its pair is fused as it is). */
function gateSettings(run: Row): { gate: 'code' | 'off'; retries: number } {
  const gate = String(run.loop_gate || '') === 'off' ? 'off' : 'code';
  const n = Number(run.loop_retries);
  let retries = run.loop_retries == null || !Number.isFinite(n) ? MAX_RETRIES : Math.min(MAX_RETRIES, Math.max(0, Math.round(n)));
  if (/^second-opinion:/.test(String(run.origin || ''))) retries = 0;
  return { gate, retries };
}

/** Pure: "tests + CI · 2 retries": what a run says will close it. */
function closesOn(run: Row): string {
  const s = gateSettings(run);
  return `${s.gate === 'code' ? 'tests + CI (code tasks)' : 'claims only (no tests/CI)'} · ${s.retries} ${s.retries === 1 ? 'retry' : 'retries'}`;
}

type TestState = 'none' | 'pending' | 'running' | 'pass' | 'fail' | 'timeout' | 'preexisting' | 'n/a';
type CiState = 'n/a' | 'pending' | 'pass' | 'fail' | 'none' | 'error';
interface Check { check: string; ok: boolean; detail: string }
interface Gate {
  v: 1;
  mode: 'code' | 'skipped' | 'unverified';
  skipped_reason: string | null;
  started_at: string;
  decided_at: string | null;
  claims: Check[] | null;
  notes: string[];
  tests: { state: TestState; commands: Array<{ dir: string; command: string }>; planned: boolean; tail: string | null; failed_command: string | null; started_at: string | null; finished_at: string | null; note: string | null };
  ci: { state: CiState; sha: string | null; slug: string | null; url: string | null; failed: string[]; tail: string | null; first_poll_at: string | null; last_poll_at: string | null; previous: { state: string; names: string[] } | null; errors: number; note: string | null };
  verdict: 'pending' | 'pass' | 'fail';
  reasons: string[];
  retryable: boolean;
}

/**
 * Pure: the checks a report gets. The agent judged the kind; the recipe may turn the code gate off; a run
 * with no repository has nothing to test. The claims (PR exists, files in the diff, cited paths exist) are
 * checked in every mode.
 */
function planGate({ report, gate, hasRepo, tests, now }: { report: Report; gate: 'code' | 'off'; hasRepo: boolean; tests: Array<{ dir: string; command: string }> | null; now: string }): Gate {
  let mode: Gate['mode'] = 'code';
  let why: string | null = null;
  if (report.legacy) { mode = 'unverified'; why = 'a bare `pa run done` with no structured report: nothing was checked'; }
  else if (report.kind === 'non-code') { mode = 'skipped'; why = `the agent judged it non-code: ${report.no_gate_reason}`; }
  else if (gate === 'off') { mode = 'skipped'; why = 'its recipe (profile) turns the code gate off'; }
  else if (!hasRepo) { mode = 'skipped'; why = 'no repository: there is nothing to test or push'; }
  const code = mode === 'code';
  // tests null: not planned yet (loopRun plans them from the branch's diff when it checks the claims).
  const planned = tests !== null;
  const list = tests || [];
  return {
    v: 1, mode, skipped_reason: why, started_at: now, decided_at: null, claims: report.legacy ? [] : null, notes: [],
    tests: { state: code ? (list.length || !planned ? 'pending' : 'none') : 'n/a', commands: code ? list : [], planned, tail: null, failed_command: null, started_at: null, finished_at: null, note: code && planned && !list.length ? 'no test command for this repo (the build.loop setting names one)' : null },
    ci: { state: code ? 'pending' : 'n/a', sha: null, slug: null, url: null, failed: [], tail: null, first_poll_at: null, last_poll_at: null, previous: null, errors: 0, note: null },
    verdict: 'pending', reasons: [], retryable: true,
  };
}

/**
 * Pure: the gate's verdict now. Claims first (a wrong claim fails at once); then, for code, the tests and CI:
 * both must pass (a repo with no test command or no CI, `none`, does not block, and is shown). A failure a fresh
 * agent cannot fix (tests that failed at the start commit too, `preexisting`; CI that never finished or could not
 * be read) is not retryable: it goes straight back to the owner. Waits while the local tests still run.
 */
function decide(g: Gate): { verdict: 'pending' | 'pass' | 'fail'; reasons: string[]; retryable: boolean } {
  if (g.claims === null) return { verdict: 'pending', reasons: [], retryable: true };
  const reasons = g.claims.filter((c) => !c.ok).map((c) => `${c.check}: ${c.detail}`);
  if (g.mode !== 'code') return reasons.length ? { verdict: 'fail', reasons, retryable: true } : { verdict: 'pass', reasons: [], retryable: true };
  let retryable = true;
  const t = g.tests.state;
  if (t === 'fail' || t === 'timeout') reasons.push(`local tests ${t === 'timeout' ? 'timed out' : 'failed'}${g.tests.failed_command ? ` (${g.tests.failed_command})` : ''}`);
  // Red at the start commit too: the tests still do not pass, but a fresh agent is not the fix; the owner decides.
  if (t === 'preexisting') { reasons.push(`local tests fail${g.tests.failed_command ? ` (${g.tests.failed_command})` : ''}, and they failed at the start commit too: not this run's doing`); retryable = false; }
  const c = g.ci.state;
  if (c === 'fail') reasons.push(`CI failed${g.ci.failed.length ? `: ${g.ci.failed.slice(0, 5).join(', ')}` : ''}`);
  if (c === 'error') { reasons.push(`CI could not be checked: ${g.ci.note || 'unknown error'}`); retryable = false; }
  const testsRunning = t === 'pending' || t === 'running';
  if (reasons.length) {
    // A claim or CI failure while the local tests still run: wait for them, their output is the better handover.
    if (testsRunning) return { verdict: 'pending', reasons: [], retryable };
    return { verdict: 'fail', reasons, retryable };
  }
  if (testsRunning || c === 'pending') return { verdict: 'pending', reasons: [], retryable };
  return { verdict: 'pass', reasons: [], retryable };
}

/** Pure: what to do with a run whose gate decided. `retriesUsed`: attempts of this Loop that already failed a check. */
function nextAction({ verdict, retryable, retriesUsed, retries }: { verdict: 'pending' | 'pass' | 'fail'; retryable: boolean; retriesUsed: number; retries: number }): 'wait' | 'pass' | 'retry' | 'hand-back' {
  if (verdict === 'pending') return 'wait';
  if (verdict === 'pass') return 'pass';
  return retryable && retriesUsed < retries ? 'retry' : 'hand-back';
}

// -------------------------------------------------------------- handover ----

const tail = (s: unknown, lines = 60, chars = 5000): string => {
  const t = String(s ?? '').replace(/\r/g, '').split('\n').slice(-lines).join('\n');
  return t.length > chars ? t.slice(-chars) : t;
};

const parse = (v: unknown): Json | null => {
  if (v && typeof v === 'object') return v as Json;
  try { return v ? JSON.parse(String(v)) : null; } catch { return null; }
};

/** Pure: one attempt as the handover tells it. */
function attemptStory(r: Row): string {
  const rep = parse(r.done_report) as Report | null;
  const g = parse(r.gate_result) as Gate | null;
  const out = [`### Attempt ${Number(r.attempt || 1)} (run #${r.id}, ${r.model}${r.profile ? `, profile ${r.profile}` : ''}): ${r.state}`];
  if (rep && !rep.legacy) {
    out.push(`- Its done report: kind ${rep.kind}; ${rep.result.replace(/\s+/g, ' ').slice(0, 600)}`);
    if (rep.pr) out.push(`- PR: ${rep.pr}`);
    if (rep.files.length) out.push(`- Files it listed: ${rep.files.slice(0, 30).join(', ')}`);
    if (rep.tested) out.push(`- How it said it tested: ${rep.tested.slice(0, 400)}`);
  } else if (r.result) out.push(`- Its result: ${String(r.result).slice(0, 400)}`);
  if (r.error) out.push(`- How it ended: ${String(r.error).slice(0, 400)}`);
  if (g?.reasons?.length) out.push(`- What failed: ${g.reasons.join('; ')}`);
  return out.join('\n');
}

/**
 * Pure: what a fresh attempt reads first (the memory of the previous runs). `why` is `gate` (the last attempt's
 * checks failed) or `blocked` (it stopped on a question the owner has now answered). The newest attempt's
 * failure detail (claims, test output tail, CI failing jobs and log tail) is given in full.
 */
function handover({ task, attempt, attempts, chain, why, diffStat = null, answer = null, blockedOn = null }: { task: string; attempt: number; attempts: number; chain: Row[]; why: 'gate' | 'blocked'; diffStat?: string | null; answer?: string | null; blockedOn?: string | null }): string {
  const last = chain[chain.length - 1] as Row;
  const g = parse(last?.gate_result) as Gate | null;
  const parts: string[] = [];
  parts.push(`## You continue earlier work (attempt ${attempt} of at most ${attempts})`);
  parts.push(why === 'gate'
    ? `An earlier agent worked on this task and reported done, but Jarvis's checks did not pass. You are a fresh agent in the SAME worktree and branch: its commits and files are here. Do not start over. Fix exactly what failed, keep what works, commit, push, and report done again with the structured report. If what failed is not something you can fix (a broken CI runner, a test that needs a credential), say so with \`pa run blocked\`.`
    : `An earlier agent on this task stopped because it needed the owner. The owner has answered. You are a fresh agent in the SAME worktree and branch: its commits and files are here. Carry on from where it stopped.`);
  parts.push(`### The task\n\n${task}`);
  if (why === 'blocked') parts.push(`### What it was blocked on\n\n${blockedOn || '(not recorded)'}\n\n### The owner's answer\n\n${answer || '(none)'}`);
  parts.push(`### What the earlier attempts did\n\n${chain.map(attemptStory).join('\n\n')}`);
  if (diffStat) parts.push(`### The branch so far (git diff --stat against the start)\n\n\`\`\`\n${tail(diffStat, 40, 3000)}\n\`\`\``);
  if (why === 'gate' && g) {
    const lines: string[] = ['### Exactly what failed'];
    for (const c of g.claims || []) if (!c.ok) lines.push(`- ${c.check}: ${c.detail}`);
    if (g.tests.state === 'fail' || g.tests.state === 'timeout') {
      lines.push(`- Local tests ${g.tests.state === 'timeout' ? 'timed out' : 'failed'}: \`${g.tests.failed_command || g.tests.commands.map((c) => c.command).join(' && ')}\` (run in ${g.tests.commands.map((c) => c.dir).join(', ') || '.'}). Output, last lines:`);
      lines.push(`\`\`\`\n${tail(g.tests.tail)}\n\`\`\``);
    }
    if (g.ci.state === 'fail') {
      lines.push(`- CI failed on ${g.ci.sha ? g.ci.sha.slice(0, 12) : 'the pushed commit'}: ${g.ci.failed.join(', ') || 'see the link'}${g.ci.url ? ` (${g.ci.url})` : ''}.`);
      if (g.ci.tail) lines.push(`Failing job log, last lines:\n\`\`\`\n${tail(g.ci.tail)}\n\`\`\``);
    }
    parts.push(lines.join('\n'));
  }
  parts.push(`### What to do\n\nFix it, push to the same branch (the PR, if there is one, updates itself), then run \`pa run done\` with the structured report again. Jarvis checks again; after the last attempt the work goes back to the owner with what was tried.`);
  return parts.join('\n\n');
}

// ------------------------------------------------------------------- view ----

type LoopState = 'working' | 'retrying' | 'verifying' | 'blocked' | 'passed' | 'skipped' | 'unverified' | 'handed-back' | 'failed' | 'stopped';

/** Pure: did this attempt fail its checks (it counts as a used retry)? */
function failedGate(r: Row): boolean {
  const g = parse(r.gate_result) as Gate | null;
  return r.state === 'failed' && g?.verdict === 'fail';
}

/** Pure: the Loop of a chain of attempts (oldest first): its state, each attempt's checks, the total cost. */
function loopView(chain: Row[]): Json {
  const runs = chain.slice().sort((a, b) => Number(a.id) - Number(b.id));
  const last = runs[runs.length - 1] as Row;
  const s = gateSettings(runs[0] as Row);
  const g = parse(last.gate_result) as Gate | null;
  let state: LoopState;
  if (LIVE.includes(String(last.state))) state = runs.length > 1 ? 'retrying' : 'working';
  else if (last.state === 'verifying') state = 'verifying';
  else if (last.state === 'blocked') state = 'blocked';
  else if (last.state === 'done') state = g?.mode === 'unverified' || !g ? 'unverified' : g.mode === 'skipped' ? 'skipped' : 'passed';
  else if (last.state === 'failed') state = g?.verdict === 'fail' ? 'handed-back' : 'failed';
  else state = 'stopped';
  const attempts = runs.map((r) => {
    const x = parse(r.gate_result) as Gate | null;
    const rep = parse(r.done_report) as Report | null;
    return {
      run: Number(r.id), attempt: Number(r.attempt || 1), state: r.state, model: r.model, cost_usd: Number(r.cost_usd || 0),
      kind: rep ? (rep.legacy ? 'legacy' : rep.kind) : null,
      mode: x?.mode || null, skipped_reason: x?.skipped_reason || null, verdict: x?.verdict || null, reasons: x?.reasons || [],
      claims: x?.claims || null, notes: x?.notes || [],
      tests: x ? { state: x.tests.state, commands: x.tests.commands, tail: x.tests.tail ? tail(x.tests.tail, 25, 2500) : null, note: x.tests.note } : null,
      ci: x ? { state: x.ci.state, sha: x.ci.sha, url: x.ci.url, failed: x.ci.failed, tail: x.ci.tail ? tail(x.ci.tail, 25, 2500) : null, note: x.ci.note } : null,
      report: rep && !rep.legacy ? rep : null,
    };
  });
  return {
    loop: Number(runs[0]?.id), state, gate: s.gate, retries: s.retries, closes_on: closesOn(runs[0] as Row),
    // A blocked attempt continued by a fresh one (its answer in the handover) does not use up a retry.
    attempt: Number(last.attempt || runs.length), max_attempts: s.retries + 1 + runs.filter((r) => r.state === 'stopped' && String(r.error || '').startsWith('blocked')).length,
    retries_used: runs.filter(failedGate).length,
    total_cost_usd: Math.round(runs.reduce((t, r) => t + Number(r.cost_usd || 0), 0) * 100) / 100,
    attempts,
  };
}

/** Pure: one line for the CLI and notices: "passed (attempt 2 of 3, $1.20 in all)". */
function loopLine(v: Json): string {
  const where = `attempt ${v.attempt} of ${v.max_attempts}${v.attempts.length > 1 ? `, $${Number(v.total_cost_usd).toFixed(2)} in all` : ''}`;
  const last = v.attempts[v.attempts.length - 1] || {};
  const why = last.reasons?.length ? `: ${last.reasons.join('; ')}` : last.skipped_reason && v.state === 'skipped' ? `: ${last.skipped_reason}` : '';
  return `loop ${v.state} (${where}; closes on ${v.closes_on})${why}`;
}

// ------------------------------------------------------------- test plan ----

/**
 * Pure: the commands that are a code task's local tests, in the run's worktree. In order: the `build.loop`
 * setting's `tests` map (repo path or folder name → command; '' or null = none), the repo's root package.json
 * `npm test`, else (a monorepo like dev-tools, one package per folder) `npm test` in each top-level folder the
 * branch changed that has a test script, in changed-files mode against the start commit when it runs
 * scripts/run-tests.js. `{{base}}` in a command is the commit the run started from.
 */
function testPlan({ repoPath, changed, setting, base, pkgTest }: { repoPath: string; changed: string[]; setting: Json | null; base: string | null; pkgTest: (dir: string) => string | null }): Array<{ dir: string; command: string }> {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const name = norm(repoPath).split('/').pop() || '';
  const fill = (c: string): string => c.replace(/\{\{base\}\}/g, base || 'HEAD');
  const map: Json = (setting && typeof setting.tests === 'object' && setting.tests) || {};
  for (const k of Object.keys(map)) {
    if (norm(k) === norm(repoPath) || k.toLowerCase() === name) return map[k] ? [{ dir: '.', command: fill(String(map[k])) }] : [];
  }
  if (pkgTest('.')) return [{ dir: '.', command: 'npm test' }];
  const dirs = [...new Set(changed.map((f) => f.replace(/\\/g, '/')).filter((f) => f.includes('/')).map((f) => f.split('/')[0] as string))].sort();
  const out: Array<{ dir: string; command: string }> = [];
  for (const d of dirs) {
    const script = pkgTest(d);
    if (!script) continue;
    out.push({ dir: d, command: /run-tests\.js/.test(script) && base ? `npm test -- --changed --since ${base}` : 'npm test' });
  }
  return out;
}

/** Pure: a citation's path ("src/a.ts:12-30" → "src/a.ts"; a URL is not a path). */
function citationPath(c: string): string | null {
  const s = String(c || '').trim();
  if (!s || /^[a-z]+:\/\//i.test(s)) return null;
  return s.replace(/#L?\d+(-L?\d+)?$/i, '').replace(/:\d+(?:[-:]\d+)*$/, '') || null;
}

/** Pure: the link to a commit's checks on GitHub. */
function ciUrl(slug: string | null, sha: string | null, pr: string | null): string | null {
  if (pr && /\/pull\/\d+/.test(pr)) return `${pr.replace(/\/+$/, '')}/checks`;
  return slug && sha ? `https://github.com/${slug}/commit/${sha}/checks` : null;
}

module.exports = {
  STATES, LIVE, OPEN, MOVES, canMove, MAX_RETRIES,
  parseReport, legacyReport, resultLine, gateSettings, closesOn, planGate, decide, nextAction,
  handover, attemptStory, loopView, loopLine, failedGate, testPlan, citationPath, ciUrl, tail, parse,
};
