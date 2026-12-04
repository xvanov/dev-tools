'use strict';

// `pa task add` — a task because you said so (src/commitments/request.js) —
// and `pa policy`, which sources may create tasks at all
// (src/commitments/sourcePolicy.js) and closing the cards it would not have made.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('../repo/types.ts').Row;
/** JSON read or built key by key (src/types.ts): loose until its producer is TypeScript. */
type Json = import('../types.ts').Json;

const { flagBool } = require('./parseArgs.ts');

const HELP = `
  Tasks
    pa task add "<what>" [--due <when>] [--for <person>] [--owed-to-me] [--project <name>]
                                         a task on your board because you asked for it
                                         --due: friday, tomorrow 3pm, 2d, 2026-11-20
                                         --for: who it is for (or, with --owed-to-me, who owes it to you)
    pa card edit <id> [--title "…"] [--details "…"] [--due <when>|--no-due] [--project <name>|--no-project]
                      [--note "…"] [--reason "…"]
                                         change a card in place instead of dismissing and recreating it:
                                         keeps its id, source link, runs and history; each edit is a row in
                                         pa ledger <id> (before, who, why) and pins the card against re-distillation
                                         --due: friday, tomorrow 3pm, 2d, 2026-11-20 (not a past date)
                                         --note: appended to the details as a dated line
                      [--estimate 4h|--no-estimate] [--after 12,15:2h|--no-after]
                                         the critical path on Plan (and on any page the card is on):
                                         --estimate: working hours, 4, 4h, 90m or 1.5d (a day is the
                                         view's hours per day); none counts 4h and is flagged
                                         --after: the cards it comes after, finish-to-start; card:lag
                                         waits that long after it, a negative lag (15:-2h) is a lead.
                                         The card's value wins over a page task's estimate/after; its
                                         Blocked lane (pa card block --by) adds links either way
    pa card settings <id> [--profile <name>] [--model m] [--effort e] [--cost-cap usd] [--wall-cap min] [--idle-after s]
                          [--second-opinion <profile>|off]
                                         what the card's next Build run starts with (the Do menu's settings); --no-<field>
                                         clears one, no flags shows them; a profile is from pa profile list.
                                         --second-opinion: research/report cards only: Do also runs the task on that other
                                         read-only profile and fuses the two reports into one (refused for coding tasks)
    pa card move <id> <column> [--by 12,15] [--waiting-on "<who>"] [--follow-up <when>] [--need "<what>"] [--reason "…"]
                                         put a card in a Plan kanban column: backlog (also inbox, next, todo),
                                         doing, blocked, on-me, waiting, done (closes it) or auto (the system
                                         places it again). blocked needs --by: the cards it waits on; when every
                                         one is done or dismissed it goes back to Backlog by itself (a ledger row
                                         says so). waiting needs --waiting-on (another person or organisation);
                                         --follow-up: friday, 3d, 2026-12-10. Your move holds until something
                                         newer happens to the card (a Build run starts, asks or ends, a question
                                         arrives, a blocker is judged)
    pa card block <id> --by 12,15 | --on-me ["<what is needed>"] | --waiting "<who>" [--follow-up <when>]
                                         the same as move to blocked / on-me / waiting
    pa card unblock <id>                 the same as move auto: the system places it again
    pa cardplan list|show <id>        the card changes waiting for your yes (one set, approved once; dashboard: Proposed card changes)
    pa cardplan apply <id> [--skip 1,3]  run the plan's changes in order (as you); --skip leaves those item numbers out
    pa cardplan discard <id>             drop the plan; nothing changes
    pa policy                            which sources may create tasks (PA_COMMITMENT_SOURCES)
    pa policy close [--teams] [--apply]  close open cards the policy would not have created
                                         (dry run without --apply; cards you acted on are kept;
                                         --teams: only the Teams cache's system threads and local copies)
`;

/**
 * Pure. `pa task add …` argv (after `task`) → request.add's options.
 * The text is every positional after `add`; a boolean flag that swallowed a
 * word (`--owed-to-me Fix it`) gives the word back.
 */
function addOptions(args: any, flags: any) {
  const words = args.slice(1).map(String);
  let owedToMe = false;
  const o = flags['owed-to-me'];
  if (typeof o === 'string') {
    owedToMe = true;
    words.unshift(o);
  } else owedToMe = flagBool(flags, 'owed-to-me');
  const str = (name: any) => (typeof flags[name] === 'string' ? flags[name] : null);
  return { text: words.join(' '), due: str('due'), for: str('for'), owedToMe, project: str('project'), via: 'cli' };
}

const CARD_USAGE = 'usage: pa card edit <id> [--title "…"] [--details "…"] [--due <when>|--no-due] [--project <name>|--no-project] [--note "…"] [--estimate 4h|--no-estimate] [--after 12,15:2h|--no-after] [--reason "…"]';

/**
 * Pure. `pa card edit <id> …` flags → editCard's edit, or an error string.
 * `--no-due` / `--no-project` arrive as `due: false` / `project: false` (parseArgs).
 */
function editOptions(flags: any): { edit: Json } | { error: string } {
  const edit: Json = {};
  const text = (name: string) => (typeof flags[name] === 'string' ? flags[name] : undefined);
  for (const name of ['title', 'details', 'note', 'reason']) {
    if (flags[name] === true) return { error: `--${name} needs a value. ${CARD_USAGE}` };
  }
  if (text('title') !== undefined) edit.title = text('title');
  if (text('details') !== undefined) edit.details = text('details');
  if (text('note') !== undefined) edit.note = text('note');
  if (text('reason') !== undefined) edit.reason = text('reason');
  if (flags.due === false) edit.due = null;
  else if (flags.due === true) return { error: `--due needs a date. ${CARD_USAGE}` };
  else if (text('due') !== undefined) edit.due = text('due');
  if (flags.project === false) edit.project = null;
  else if (flags.project === true) return { error: `--project needs a name. ${CARD_USAGE}` };
  else if (text('project') !== undefined) edit.project = text('project');
  // --estimate 4 and --after 12 may arrive as numbers.
  if (flags.estimate === false) edit.estimate = null;
  else if (flags.estimate === true) return { error: `--estimate needs working hours: 4, 4h, 90m, 1.5d. ${CARD_USAGE}` };
  else if (flags.estimate !== undefined) edit.estimate = String(flags.estimate);
  if (flags.after === false) edit.after = null;
  else if (flags.after === true) return { error: `--after needs card ids: 12,15:2h. ${CARD_USAGE}` };
  else if (flags.after !== undefined) edit.after = String(flags.after);
  return { edit };
}

const SETTINGS_USAGE = 'usage: pa card settings <id> [--profile <name>] [--model haiku|sonnet|opus|fable] [--effort low|medium|high|xhigh|max] [--cost-cap <usd>] [--wall-cap <min>] [--idle-after <s>] [--second-opinion <profile>|off]  (--no-<field> clears one; no flags shows them)';

/** Pure. `pa card settings <id> …` flags → setForCard's patch (empty: just show), or an error string. */
function settingsPatch(flags: any): { patch: Json } | { error: string } {
  const patch: Json = {};
  for (const [flag, key, num] of [['profile', 'profile', false], ['model', 'model', false], ['effort', 'effort', false], ['cost-cap', 'costCapUsd', true], ['wall-cap', 'wallCapMin', true], ['idle-after', 'idleAfterS', true], ['second-opinion', 'secondOpinion', false]] as const) {
    const v = flags[flag];
    if (v === undefined) continue;
    if (v === false || (key === 'secondOpinion' && String(v).toLowerCase() === 'off')) patch[key] = null;
    else if (v === true) return { error: `--${flag} needs a value. ${SETTINGS_USAGE}` };
    else if (num) {
      if (!(Number(v) > 0)) return { error: `--${flag} must be a positive number` };
      patch[key] = Number(v);
    } else patch[key] = String(v);
  }
  return { patch };
}

const MOVE_USAGE = 'usage: pa card move <id> backlog|doing|blocked|on-me|waiting|done|auto [--by 12,15] [--waiting-on "<who>"] [--follow-up <when>] [--need "<what>"] [--reason "…"]\n       pa card block <id> --by 12,15 | --on-me ["<what is needed>"] | --waiting "<who>" [--follow-up <when>]\n       pa card unblock <id>';

/**
 * Pure. `pa card move|block|unblock <id> …` → lanes.move's input, or an error string.
 * block: `--by 12,15` (the cards it waits on), `--on-me` (its value, if any, is what is needed) or
 * `--waiting "<who>"`; unblock: back to automatic.
 */
function moveOptions(sub: string, args: any[], flags: any): { id: number; input: Json } | { error: string } {
  const id = Number(args[1]);
  if (!Number.isInteger(id) || id < 1) return { error: MOVE_USAGE };
  const str = (name: string) => (typeof flags[name] === 'string' ? flags[name] : undefined);
  for (const name of ['waiting-on', 'waiting', 'follow-up', 'need', 'reason', 'by']) {
    if (flags[name] === true) return { error: `--${name} needs a value. ${MOVE_USAGE}` };
  }
  // --by 12 arrives as a number from some parsers; --by 12,15 as text.
  const by = flags.by === undefined || flags.by === false ? undefined : String(flags.by);
  const input: Json = { reason: str('reason'), follow_up: str('follow-up') };
  if (sub === 'unblock') input.lane = 'auto';
  else if (sub === 'block') {
    const onMe = flags['on-me'] !== undefined && flags['on-me'] !== false;
    const waiting = str('waiting') ?? str('waiting-on');
    if ([onMe, Boolean(waiting), by !== undefined].filter(Boolean).length !== 1) return { error: `give one of --by <card ids>, --on-me or --waiting "<who>". ${MOVE_USAGE}` };
    if (by !== undefined) {
      input.lane = 'blocked';
      input.by = by;
    } else {
      input.lane = onMe ? 'on_me' : 'waiting';
      if (onMe) input.need = typeof flags['on-me'] === 'string' ? flags['on-me'] : str('need');
      else input.waiting_on = waiting;
    }
  } else {
    if (!args[2]) return { error: MOVE_USAGE };
    input.lane = String(args[2]);
    input.waiting_on = str('waiting-on') ?? str('waiting');
    input.need = str('need');
    if (by !== undefined) input.by = by;
  }
  return { id, input };
}

function make(out: any, fail: any) {
  return {
    async task(args: any, flags: any) {
      const sub = String(args[0] || '').toLowerCase();
      if (sub !== 'add') return fail(require('../commitments/request.ts').USAGE);
      const request = require('../commitments/request.ts');
      const r = await request.add(addOptions(args, flags));
      out(request.describe(r));
    },

    async card(args: any, flags: any) {
      if (String(args[0] || '').toLowerCase() === 'settings') {
        const id = Number(args[1]);
        if (!id) return fail(SETTINGS_USAGE);
        const o = settingsPatch(flags);
        if ('error' in o) return fail(o.error);
        const B = require('../build/index.ts');
        const r = Object.keys(o.patch).length ? await B.setForCard(id, o.patch) : await B.forCard(id);
        const s = r.settings;
        out(`#${r.card} next run: profile ${s.profile || '-'} · model ${s.model} · effort ${s.effort || 'default'} · $${s.costCapUsd} · ${s.wallCapMin} min · idle ${s.idleAfterS}s${s.secondOpinion ? ` · second opinion: ${s.secondOpinion}` : ''}`);
        out(`  the card's own: ${Object.keys(r.overrides).length ? JSON.stringify(r.overrides) : 'none (the profile and defaults apply)'}`);
        return;
      }
      const sub = String(args[0] || '').toLowerCase();
      if (sub === 'move' || sub === 'block' || sub === 'unblock') {
        const o = moveOptions(sub, args, flags);
        if ('error' in o) return fail(o.error);
        const r = await require('../commitments/lanes.ts').move(o.id, o.input);
        out(`#${r.id} ${r.line}${r.was ? ` (was ${r.was}, placed by hand)` : ''}`);
        return;
      }
      if (sub !== 'edit') return fail(`${CARD_USAGE}\n${SETTINGS_USAGE}\n${MOVE_USAGE}`);
      const id = Number(args[1]);
      if (!id) return fail(CARD_USAGE);
      const o = editOptions(flags);
      if ('error' in o) return fail(o.error);
      const r = await require('../commitments.ts').editCard(id, o.edit);
      if (!r.changed.length) return out(`#${r.id} unchanged · ${r.card.summary}`);
      out(`#${r.id} edited (${r.changed.join(', ')}) · ${r.card.summary}`);
      for (const [k, v] of Object.entries(r.before)) out(`  ${k}: ${v == null ? '(none)' : String(v).replace(/\s+/g, ' ').slice(0, 100)} -> ${r.after[k] == null ? '(none)' : String(r.after[k]).replace(/\s+/g, ' ').slice(0, 100)}`);
    },

    async cardplan(args: any, flags: any) {
      const sub = String(args[0] || 'list').toLowerCase();
      const plans = require('../cardplans.ts');
      const MARK: Record<string, string> = { applied: '✓', failed: '✗', skipped: '-', pending: ' ', running: '…' };
      const print = (p: Json) => {
        out(`plan #${p.id} · ${p.status} · ${p.title}${p.items.length ? ` · ${p.items.length} change${p.items.length === 1 ? '' : 's'}` : ''}`);
        if (p.rationale) out(`  ${p.rationale}`);
        for (const s of p.sources || []) out(`  source: ${s}`);
        for (const i of p.items) out(`  ${i.n}. [${MARK[i.status] || '?'}] ${i.enabled ? '' : '(unticked) '}${i.line}${i.error ? ` — ${i.error}` : ''}`);
      };
      if (sub === 'list') {
        const all = await plans.list({});
        if (!all.length) return out('no card plans waiting');
        for (const p of all) print(p);
        return;
      }
      const id = Number(args[1]);
      if (!['show', 'apply', 'discard'].includes(sub) || !id) return fail('usage: pa cardplan list | show <id> | apply <id> [--skip 1,3] | discard <id>');
      if (sub === 'show') return print(await plans.show(id));
      if (sub === 'discard') return print(await plans.discard(id));
      if (flags.skip === true) return fail('--skip needs item numbers, e.g. --skip 1,3');
      const r = await plans.apply(id, { skip: typeof flags.skip === 'string' ? flags.skip : [] });
      print(r);
      out(`${r.applied} applied · ${r.failed} failed · ${r.skipped} skipped${r.ran === 0 ? ' (nothing left to run)' : ''}`);
    },

    async policy(args: any, flags: any) {
      const sub = String(args[0] || '').toLowerCase();
      const policy = require('../commitments/sourcePolicy.ts');
      if (!sub || sub === 'show') {
        const d = policy.describe();
        out(`PA_COMMITMENT_SOURCES=${d.spec}`);
        out(`  create tasks:   ${d.allowed.join(', ') || '(none)'}`);
        out(`  evidence only:  ${d.excluded.join(', ') || '(none)'}`);
        if (d.unknown.length) out(`  not a known source or group: ${d.unknown.join(', ')}`);
        out('  Within those, only a person asking counts: no bots or automated mail, not your own GitHub activity.');
        return;
      }
      if (sub !== 'close') return fail('usage: pa policy [close [--teams] [--apply]]');
      const apply = flagBool(flags, 'apply');
      const teams = flagBool(flags, 'teams');
      const pc = require('../commitments/policyClose.ts');
      const r = await pc.run({ apply, teams });
      out(pc.report(r, { apply, teams }));
    },
  };
}

module.exports = { make, HELP, addOptions, editOptions, settingsPatch, moveOptions };
