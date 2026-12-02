'use strict';

// `pa run` — Build agents (PLAN.md D30). The agent calls note|ask|blocked|done (its run
// id is $JARVIS_RUN_ID); Jarvis and you call list|status|reply|send|stop. A structured
// `done` goes to the Loop (src/build/loop.ts, D38): Jarvis checks it before the run is done.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;

const HELP = `
  Build agents (one agent per task: Claude Code, or opencode for an opencode model or tier)
    pa run list [--all]                 live runs (--all: recent ones too)
    pa run status <id>                  one run: state, cost, steps, messages, and its Loop (attempts, checks, CI link)
    pa run stop <id>                    kill its session
    pa run idle <id> <seconds>          how long it may be silent before it is flagged idle
    pa run export [--since <date>]      JSONL summary of every ended run (tokens, cost, tool calls, result)
    pa run reply <id> "<answer>" [--ask <n>]   answer the run's open question or blocker (a blocked run resumes)
    pa run reply <id> --answer q1=<a> --answer q2=<b>   answer a questionnaire (a free text may stand in for a lone question)
    pa run send <id> "<text>"           type text into its live session
    pa run sessions                     Run sessions: agent sessions opened in termhub by hand, and the Plan card each works on
    pa run match [<machine>/]<session> --card <id> | --unplanned | --auto
                                        correct a Run session's Plan match (--auto: back to the automatic verdict)
    Inside an agent (the run id is $JARVIS_RUN_ID):
    pa run note "<text>"                progress or an FYI; does not wait
    pa run ask "<question>"             needs a human: waits (PA_BUILD_ASK_TIMEOUT_MIN, default 4 h; off the wall-clock cap) and prints the answer
    pa run ask --q "<question>" [--option a --option b] --q "<next>" ...   several decisions in one ask
    pa run ask --json <file>            the same from {"questions":[{"id","text","options":[],"allowFree":true}]}
    pa run blocked "<what I need>"      cannot go on without the owner: the run is blocked until answered; then end your turn
    pa run done --kind code --pr <url> [--files a,b] [--commit <sha>] --tested "<how>" --result "<summary>"
    pa run done --kind non-code --why "<why tests/CI do not apply>" [--report <file>] [--cite path:line]... --result "<outcome>"
    pa run done --json <file>           the same report as JSON {kind, result, pr, branch, commit, files, tested, report, citations, no_gate_reason}
                                        Jarvis then checks it (the Loop): a code task's tests and CI must pass; a failed
                                        check starts a fresh agent on the branch; after the last retry it comes back to you
    pa run done --result "<one line>"   (legacy, no --kind: done at once, shown as unverified)
    pa run spawn --task "<piece>" [--repo p] [--profile name] [--model m] [--cost-cap usd]
                                        start a CHILD Build run for an independent piece (D42): its own agent, worktree and
                                        Loop; depth limit PA_BUILD_MAX_DEPTH (2), PA_BUILD_MAX_CHILDREN (4) open at once, and
                                        the tree shares the root's cost cap. You are told in your session when it ends.
    pa run children [<id>]              this run's children: state, result, branch, and the tree's budget
    pa run wait [<id>...] [--timeout-min n]   wait (off your time cap) until the children end, or the named runs; at most
                                        n minutes (default 8): call again while they work. Outside a run, waits on the named runs
  The owner:
    pa run budget <id> <usd>|--clear    the cost cap of a run's whole tree (default: the root run's own cost cap)
`;

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** The questionnaire of `pa run ask`: `--json <file>`, or each `--q "…"` with the `--option`s after it; null for a plain ask. */
function askQuestions(flags: Row, ordered: Array<[string, string]>): unknown {
  const file = str(flags.json);
  if (file) {
    try { return JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch (err) { throw new Error(`cannot read the questions from ${file}: ${(err as Error).message}`); }
  }
  const qs: Array<{ text: string; options: string[] }> = [];
  for (const [name, value] of ordered) {
    if (name === 'q') qs.push({ text: value, options: [] });
    else if (name === 'option') {
      const last = qs[qs.length - 1];
      if (!last) throw new Error('--option comes after the --q it belongs to');
      last.options.push(value);
    }
  }
  return qs.length ? { questions: qs } : null;
}

/** `--answer q1=text` (repeatable) as {q1: text}; null when none were given. */
function answerFlags(list: unknown): Record<string, string> | null {
  if (!Array.isArray(list) || !list.length) return null;
  const out: Record<string, string> = {};
  for (const item of list) {
    const eq = String(item).indexOf('=');
    if (eq < 1) throw new Error(`--answer takes <question id>=<answer>, got "${item}"`);
    out[String(item).slice(0, eq).trim()] = String(item).slice(eq + 1);
  }
  return out;
}

/** The structured done report from `pa run done` flags or `--json <file>`, or null for a legacy `--result` line. */
function doneReport(flags: Row, lists: Row): Row | null {
  const file = str(flags.json);
  if (file) {
    try { return JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch (err) { throw new Error(`cannot read the done report from ${file}: ${(err as Error).message}`); }
  }
  if (!str(flags.kind)) return null;
  const many = (name: string, plural: string): string[] => [...(Array.isArray(lists[name]) ? lists[name] : []), ...(Array.isArray(lists[plural]) ? lists[plural] : [])].flatMap((v: string) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  return {
    kind: str(flags.kind), result: str(flags.result), pr: str(flags.pr), branch: str(flags.branch), commit: str(flags.commit),
    files: many('file', 'files'), tested: str(flags.tested), report: str(flags.report), citations: many('cite', 'citations'),
    no_gate_reason: str(flags.why) || str(flags.reason),
  };
}

/** A run's tree as lines (D42): parent, children, budget; none for a run outside a tree. */
async function treeLines(r: Row): Promise<string[]> {
  const t = await require('../build/tree.ts').view(r);
  if (!t) return [];
  const out = [`  tree: root #${t.root}, depth ${t.depth} of ${t.max_depth}${t.parent ? `, parent #${t.parent}` : ''} · budget $${t.budget.spent_usd.toFixed(2)} spent of $${t.budget.cap_usd.toFixed(2)} ($${t.budget.reserved_usd.toFixed(2)} held by working children, $${t.budget.left_usd.toFixed(2)} left)`];
  for (const c of t.children) out.push(`    child #${c.id} ${c.state}${c.attempt > 1 ? ` (attempt ${c.attempt})` : ''} $${c.cost_usd.toFixed(2)}  ${String(c.task).slice(0, 60)}${c.result ? `  → ${String(c.result).slice(0, 120)}` : c.error ? `  ✗ ${String(c.error).slice(0, 120)}` : ''}${c.branch ? `  [${c.branch}]` : ''}`);
  return out;
}

/** The Loop of a run as lines for `pa run status`. */
async function loopLines(r: Row): Promise<string[]> {
  const L = require('../build/loop.ts');
  const v = await require('../build/loopRun.ts').view(r);
  const lines = [`  ${L.loopLine(v)}`];
  for (const a of v.attempts) {
    const parts = [`attempt ${a.attempt}: #${a.run} ${a.state}`, `$${Number(a.cost_usd).toFixed(2)}`];
    if (a.kind) parts.push(`report ${a.kind}`);
    if (a.mode === 'skipped') parts.push(`tests/CI skipped: ${a.skipped_reason}`);
    if (a.mode === 'unverified') parts.push('unverified (no structured report)');
    if (a.tests && a.mode === 'code') parts.push(`tests ${a.tests.state}`);
    if (a.ci && a.mode === 'code') parts.push(`CI ${a.ci.state}${a.ci.url ? ` ${a.ci.url}` : ''}`);
    lines.push(`    ${parts.join(' · ')}`);
    for (const c of a.claims || []) if (!c.ok) lines.push(`      ✗ ${c.check}: ${c.detail}`);
    if (a.verdict === 'fail' && a.tests?.tail && (a.tests.state === 'fail' || a.tests.state === 'timeout')) lines.push(...String(a.tests.tail).split('\n').slice(-8).map((x: string) => `      | ${x}`));
  }
  return lines;
}

function make(out: (s: string) => void, fail: (s: string) => void) {
  const B = () => require('../build/index.ts');
  const M = () => require('../build/messages.ts');

  /**
   * The run id. Jarvis's verbs take it as the first word (`pa run reply 7 "…"`);
   * an agent's (`note`, `ask`, `done`) get it from $JARVIS_RUN_ID first, so a
   * number in its own text is never read as one.
   */
  function runId(args: string[], flags: Row): { id: number; used: boolean } {
    const agent = ['note', 'ask', 'done', 'blocked'].includes(String(args[0]));
    const first = /^\d+$/.test(String(args[1] ?? '')) ? Number(args[1]) : null;
    const env = Number(process.env.JARVIS_RUN_ID) || null;
    const id = Number(flags.run) || (agent ? env || first : first || env);
    if (!Number.isInteger(id) || (id as number) <= 0) throw new Error('which run? give its id (inside an agent, $JARVIS_RUN_ID is set)');
    return { id: id as number, used: id === first && !(agent && env) };
  }

  /** The words after the verb, without the run id when it was given as one. */
  const words = (args: string[], used: boolean): string => args.slice(used ? 2 : 1).map(String).join(' ');

  const money = (n: unknown) => `$${Number(n || 0).toFixed(2)}`;
  const line = (r: Row) => `#${r.id}  ${String(r.state).padEnd(8)}  ${String(r.model).padEnd(6)}  ${money(r.cost_usd).padStart(6)}  ${String(r.task).slice(0, 70)}${r.result ? `  → ${r.result}` : ''}`;

  return {
    async run(args: string[], flags: Row, lists: Row = {}, ordered: Array<[string, string]> = []) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'list') {
        const rows: Row[] = await B().list({ live: !flags.all, limit: 30 });
        out(rows.length ? rows.map(line).join('\n') : 'no runs');
        return;
      }
      if (sub === 'status') {
        const r = await B().get(runId(args, flags).id);
        if (!r) return fail('no such run');
        out(line(r));
        if (r.url) out(`  open: ${r.url}`);
        if (r.branch) out(`  branch: ${r.branch}`);
        if (r.error) out(`  note: ${r.error}`);
        for (const l of await loopLines(r)) out(l);
        for (const l of await treeLines(r)) out(l);
        return;
      }
      // Run trees (D42, src/build/tree.ts).
      if (sub === 'spawn') {
        const parent = Number(process.env.JARVIS_RUN_ID) || Number(flags.parent) || null;
        if (!parent) return fail('pa run spawn starts a child of the Build run you are in ($JARVIS_RUN_ID); outside a run use pa do');
        const task = str(flags.task) || words(args, false) || null;
        if (!task) return fail('usage: pa run spawn --task "<the independent piece, and what done means>" [--repo p] [--profile name] [--model m] [--cost-cap usd]');
        const cap = flags['cost-cap'] != null && flags['cost-cap'] !== true ? Number(flags['cost-cap']) : null;
        if (cap != null && !(cap > 0)) return fail('--cost-cap must be a positive number of dollars');
        const r = await B().start({ task, parentRunId: parent, repoPath: str(flags.repo), profile: str(flags.profile), model: str(flags.model), effort: str(flags.effort), costCapUsd: cap });
        out(`child run #${r.id} started (depth ${r.depth}, cost cap $${Number(r.cost_cap_usd).toFixed(2)}${r.branch ? `, branch ${r.branch}` : ''}). You are told here when it ends; meanwhile: pa run children, pa run wait`);
        return;
      }
      if (sub === 'children') {
        const r = await B().get(runId(args, flags).id);
        if (!r) return fail('no such run');
        const lines = await treeLines(r);
        out(lines.length ? lines.join('\n') : `run #${r.id} has no children`);
        return;
      }
      if (sub === 'wait') {
        const T = require('../build/tree.ts');
        const ids = args.slice(1).filter((a) => /^\d+$/.test(String(a))).map(Number);
        const mins = flags['timeout-min'] != null ? Number(flags['timeout-min']) : 8;
        if (!(mins > 0 && mins <= 60)) return fail('--timeout-min is 1 to 60');
        const me = Number(process.env.JARVIS_RUN_ID) || null;
        const v = me ? await T.wait(me, ids, { timeoutMs: mins * 60_000 }) : await T.waitFor(ids, { timeoutMs: mins * 60_000 });
        for (const c of v.ended) out(T.endLine(c));
        for (const c of v.open) out(`[run #${c.id}] still ${c.state}: ${String(c.task).slice(0, 80)}`);
        out(v.open.length ? `${v.open.length} still working: call pa run wait again` : 'all ended');
        return;
      }
      if (sub === 'budget') {
        if (process.env.JARVIS_RUN_ID) return fail('a Build agent cannot change its own budget: ask the owner (pa run ask)');
        const id = Number(args[1]);
        if (!id) return fail('usage: pa run budget <run> <usd> | --clear');
        const r = await require('../build/tree.ts').setBudget(id, flags.clear ? null : args[2]);
        out(`tree of run #${r.id}: budget ${r.tree_cap_usd ? `$${Number(r.tree_cap_usd).toFixed(2)}` : `its own cost cap ($${Number(r.cost_cap_usd).toFixed(2)})`}`);
        return;
      }
      // Run sessions (src/build/runSessions.ts): observed only; the match is the one thing set here.
      if (sub === 'sessions') {
        const v = await require('../build/runSessions.ts').list();
        for (const e of v.errors) out(`(${e.machine} did not answer: ${e.error})`);
        if (!v.sessions.length) return out('no Run sessions (agent sessions opened in termhub by hand)');
        for (const x of v.sessions) {
          const c = x.verdict.card;
          const verdict = x.verdict.state === 'planned' ? `card #${c?.id}${c?.title ? ` ${c.title}` : ''}` : x.verdict.state === 'unplanned' ? 'NOT IN PLAN' : 'not judged yet';
          const cost = x.cost_usd == null ? '' : `  $${Number(x.cost_usd).toFixed(2)} ${x.cost_is}`;
          out(`${x.machine}/${x.id}  ${x.harness}  ${String(x.title).slice(0, 40)}  ${x.cwd}${cost}\n    ${verdict}  (${x.verdict.source || '-'}${x.verdict.reason ? `: ${x.verdict.reason}` : ''})`);
        }
        return;
      }
      if (sub === 'match') {
        const ref = String(args[1] || '');
        const slash = ref.lastIndexOf('/');
        const r = await require('../build/runSessions.ts').setMatch({
          machine: slash > 0 ? ref.slice(0, slash) : null, session: slash > 0 ? ref.slice(slash + 1) : ref,
          card: flags.card != null && flags.card !== true ? String(flags.card) : null, unplanned: flags.unplanned === true, auto: flags.auto === true,
        });
        const c = r.verdict?.card;
        out(`${r.machine}/${r.id}: ${r.verdict?.state === 'planned' ? `card #${c?.id}${c?.title ? ` ${c.title}` : ''}` : r.verdict?.state}${r.verdict?.source === 'manual' ? ' (by hand)' : ''}`);
        return;
      }
      if (sub === 'idle') {
        const r = await B().setIdle(runId(args, flags).id, args[2]);
        out(`run #${r.id} idle after ${r.idle_after_s} s`);
        return;
      }
      if (sub === 'export') {
        for (const s of require('../build/track.ts').exportSummaries(str(flags.since))) out(JSON.stringify(s));
        return;
      }
      if (sub === 'stop') {
        const r = await B().stop(runId(args, flags).id);
        out(`run #${r.id} ${r.state}`);
        return;
      }
      if (sub === 'done') {
        const w = runId(args, flags);
        const rep = doneReport(flags, lists);
        const r = await B().done(w.id, rep || str(flags.result) || words(args, w.used));
        if (r.state === 'verifying') out(`run #${r.id}: report received. Jarvis now checks it (${require('../build/loop.ts').closesOn(r)}). Stop here and end your turn: if a check fails, a fresh agent continues with what failed.`);
        else out(`run #${r.id} done (unverified: no --kind report)`);
        return;
      }
      if (sub === 'blocked') {
        const w = runId(args, flags);
        const r = await require('../build/loopRun.ts').blocked(w.id, str(flags.need) || words(args, w.used));
        out(`run #${r.id} is blocked; the owner has been told. Stop now and end your turn: the answer will be typed into this session (or a fresh agent continues with it).`);
        return;
      }
      if (sub === 'note') {
        const w = runId(args, flags);
        await M().note(w.id, words(args, w.used));
        out('noted');
        return;
      }
      if (sub === 'ask') {
        const w = runId(args, flags);
        const questions = askQuestions(flags, ordered);
        const r = await M().ask(w.id, questions || words(args, w.used));
        const mins = Math.round(M().askTimeoutMs() / 60_000);
        out(r.answered ? r.answer : `NO ANSWER YET: nobody answered within ${mins} min. Carry on with the safest default for each open question (note the choice with \`pa run note\`), or stop with \`pa run done\` saying what is blocked.`);
        return;
      }
      if (sub === 'reply') {
        const w = runId(args, flags);
        const given = answerFlags(lists.answer);
        const r = await M().reply(w.id, words(args, w.used), flags.ask != null ? Number(flags.ask) : null, given);
        out(`answered #${r.id} on run #${r.run_id}${r.resumed ? `: ${r.resumed}` : ''}`);
        return;
      }
      if (sub === 'send') {
        const w = runId(args, flags);
        await M().send(w.id, words(args, w.used));
        out('sent');
        return;
      }
      fail(HELP);
    },
  };
}

module.exports = { make, HELP, doneReport };
