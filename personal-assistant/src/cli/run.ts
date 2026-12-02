'use strict';

// `pa run` — Build agents (PLAN.md D30). The agent calls note|ask|done (its run
// id is $JARVIS_RUN_ID); Jarvis and you call list|status|reply|send|stop.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;

const HELP = `
  Build agents (one agent per task: Claude Code, or opencode for an opencode model or tier)
    pa run list [--all]                 live runs (--all: recent ones too)
    pa run status <id>                  one run: state, cost, steps, messages
    pa run stop <id>                    kill its session
    pa run idle <id> <seconds>          how long it may be silent before it is flagged idle
    pa run export [--since <date>]      JSONL summary of every ended run (tokens, cost, tool calls, result)
    pa run reply <id> "<answer>" [--ask <n>]   answer the run's open question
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
    pa run done --result "<PR url | report path | one line>"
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

function make(out: (s: string) => void, fail: (s: string) => void) {
  const B = () => require('../build/index.ts');
  const M = () => require('../build/messages.ts');

  /**
   * The run id. Jarvis's verbs take it as the first word (`pa run reply 7 "…"`);
   * an agent's (`note`, `ask`, `done`) get it from $JARVIS_RUN_ID first, so a
   * number in its own text is never read as one.
   */
  function runId(args: string[], flags: Row): { id: number; used: boolean } {
    const agent = ['note', 'ask', 'done'].includes(String(args[0]));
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
        const r = await B().done(w.id, str(flags.result) || words(args, w.used));
        out(`run #${r.id} done`);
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
        out(`answered #${r.id} on run #${r.run_id}`);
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

module.exports = { make, HELP };
