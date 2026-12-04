'use strict';

// `pa plan cpm`: the critical path over Plan's cards, the terminal side of the board's Critical path view
// (src/commitments/schedule.ts over src/pages/cpm.ts), and the project settings it uses.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;

const { flagBool } = require('./parseArgs.ts');

const HELP = `
  Plan's critical path (the dashboard's Plan tab: Kanban | Critical path)
    pa plan cpm [--project <name>|-] [--q "words"] [--json]
                                         the critical path over the cards the board shows (its 60
                                         soonest-due open cards and the last three days' closes),
                                         filtered like the board; --q every word in the title, id, who
                                         or project. --project one project (its settings apply; - is no
                                         project): then every open card of the project too, whatever the
                                         board's cap, and its cards done in the project's window
    pa plan cpm --project <name> [--deadline 2026-12-11T17:00|--no-deadline] [--hours-per-day 24]
                                         set the project's deadline (local time) and working hours in one
                                         calendar day (default 24, no deadline), then show it
  Each card: its own estimate and after (pa card edit <id> --estimate 4h --after 12,15:2h), else a page
  task's (pa help page), else 4h, flagged; its Blocked lane (pa card block <id> --by 12) adds links.
  Done cards finish at their close time, open ones start no earlier than now; loops are reported and
  their closing link ignored. Settings are per project; with every project shown there is no deadline
  and a 24-hour day.
`;

const USAGE = 'usage: pa plan cpm [--project <name>|-] [--q "words"] [--json] [--deadline <time>|--no-deadline] [--hours-per-day n]';

/** Pure. `pa plan …` → {verb, project, q, json, patch} or {error}. */
function parse(args: string[], flags: Json): Json {
  if (String(args[0] || '') !== 'cpm') return { error: USAGE };
  const str = (k: string) => (typeof flags[k] === 'string' || typeof flags[k] === 'number' ? String(flags[k]) : undefined);
  for (const k of ['project', 'q', 'deadline', 'hours-per-day']) if (flags[k] === true) return { error: `--${k} needs a value. ${USAGE}` };
  const patch: Json = {};
  if (flags.deadline === false) patch.deadline = null;
  else if (str('deadline') !== undefined) patch.deadline = str('deadline');
  if (flags['hours-per-day'] === false) patch.hoursPerDay = null;
  else if (str('hours-per-day') !== undefined) patch.hoursPerDay = Number(str('hours-per-day'));
  const project = str('project') ?? null;
  if (Object.keys(patch).length && (!project || project === '-')) return { error: `settings belong to a project: give --project <name>. ${USAGE}` };
  return { verb: 'cpm', project, q: str('q') ?? '', json: flagBool(flags, 'json'), patch };
}

function make(out: (s: string) => void, fail: (s: string) => void) {
  async function plan(args: string[], flags: Json) {
    const cmd = parse(args, flags);
    if (cmd.error) return fail(cmd.error);
    const S = require('../commitments/schedule.ts');
    if (Object.keys(cmd.patch).length) {
      const s = await S.setSettings(cmd.project, cmd.patch);
      out(`  ${s.project}: deadline ${s.deadline || 'none'} · ${s.hoursPerDay} working hours per day`);
    }
    // The board's cards, filtered the way the board filters them (kanban.client.js matches).
    const st = await require('../dashboard/server.ts').state();
    const K = require('../dashboard/kanban.client.js');
    const filter = { q: cmd.q, project: cmd.project || '' };
    const open = (st.board?.onMe || []).filter((c: Json) => !c.standalone && K.matches(c, filter));
    const closed = (st.closed || []).filter((c: Json) => K.matches(c, filter));
    const ids = [...open, ...closed].map((c: Json) => Number(c.id));
    const r = await S.forCards(ids, { project: cmd.project, q: cmd.q });
    if (cmd.json) return out(JSON.stringify(r, null, 2));
    if (r.cpm.error) return fail(`  the critical path could not be computed: ${r.cpm.error}`);
    const lane = new Map(open.map((c: Json) => [Number(c.id), c.lane]));
    for (const t of r.cpm.tasks) if (!t.done && lane.get(t.card)) t.status = lane.get(t.card);
    const where = cmd.project === '-' ? 'cards with no project' : cmd.project ? r.settings.project || cmd.project : 'every project';
    require('./page.ts').printCpm(out, `Plan, ${where}${cmd.q ? ` matching "${cmd.q}"` : ''} (${r.shown} cards${r.scope.kind === 'project' ? `: ${r.scope.fromBoard} on the board, ${r.scope.added} more of the project; done since ${new Date(r.scope.closedSince).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''})`, r.cpm);
  }
  return { plan };
}

module.exports = { make, parse, HELP };
