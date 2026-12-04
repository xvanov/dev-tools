'use strict';

// `pa page` — Jarvis pages (src/pages): a plan with a map and a task list,
// kept in one JSON file, shown on the dashboard and exported or published as
// one HTML file. Kept in its own file so cli/index.js only has to wire it in.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

/** JSON read or built key by key (src/types.ts): loose until its producer is TypeScript. */
type Json = import('../types.ts').Json;

const { flagBool } = require('./parseArgs.ts');

const HELP = `
  Pages (a plan with a map and tasks; one JSON file is the source of truth)
    pa page list                       every page: progress, what is being worked on, where published
    pa page show <slug>                one page with its tasks, read live from their cards
    pa page import <file.json>         validate a page file and store it (PA_PAGES_DIR, default <data dir>/pages)
    pa page export <slug> [--out p]    write the self-contained HTML (default <pages dir>/<slug>.html)
    pa page doing <slug> <card> [--off]  mark (or unmark) the task being worked on
    pa page publish <slug>             export, then publish to claude.ai with the claude CLI (Artifact
                                       tool); later publishes update the same link
    pa page cpm <slug> [--json]        the critical path: projected finish vs the deadline, the path,
                                       and every task's dates and slack
    pa page cards <slug> [--apply] [--force]
                                       copy the tasks' estimate and after onto their cards (pa card edit)
                                       and the page's deadline and hoursPerDay onto its project, for
                                       Plan's Critical path view; a dry run without --apply; a card or
                                       project that has its own value keeps it unless --force
  The dashboard shows each page at /pages/<slug> (its critical path at /pages/<slug>/cpm) and
  lists them on Plan. The worker's \`pages\` pass re-exports a page whose cards changed and
  republishes a published one at most every 10 minutes (PA_PAGES_REPUBLISH=off stops that).

  Critical path fields (all optional; edit the page file, then pa page import it). A card's own
  estimate and after (pa card edit <id> --estimate 4h --after 12,15:2h) win over these; the task's
  are the fallback, and the board's Critical path view reads the same values:
    on a task   "estimate": 4 | "4h" | "90m" | "1.5d"     working hours (a day is hoursPerDay);
                                                         none: 4h, marked "estimate missing"
                "after": [12, {"card": 15, "lag": "2h"}]  finish-to-start predecessors on this page;
                                                         a negative lag ("-2h") is a lead
    on the page "start": "2026-12-01T09:00"              default: the earliest due day, else now
                "deadline": "2026-12-11T17:00"           times without a zone are this machine's
                "hoursPerDay": 8                          working hours in one calendar day
  A card in Plan's Blocked column (pa card block <id> --by 12) also waits on those cards (lag 0).
  Time is simple: hoursPerDay working hours spread over each calendar day, no nights or weekends.
  Done tasks sit at their card's close time; open ones start no earlier than now, with their
  whole estimate. Loops are reported and their closing link ignored.
`;

/** `pa page <verb> …` as a plain object, or {error}. Pure: test/pages.test.js. */
function parse(args: string[], flags: Json): Json {
  const [verb, a, b] = args;
  const need = (ok: boolean, usage: string) => (ok ? null : { error: `usage: pa page ${usage}` });
  switch (verb) {
    case undefined:
    case 'list':
      return { verb: 'list' };
    case 'show':
      return need(Boolean(a), 'show <slug>') || { verb, slug: a };
    case 'import':
      return need(Boolean(a), 'import <file.json>') || { verb, file: a };
    case 'export':
      return need(Boolean(a), 'export <slug> [--out path]') || { verb, slug: a, out: typeof flags.out === 'string' ? flags.out : null };
    case 'doing': {
      const card = Number(b);
      return need(Boolean(a) && Number.isInteger(card) && card > 0, 'doing <slug> <card> [--off]') || { verb, slug: a, card, on: !flagBool(flags, 'off') };
    }
    case 'publish':
      return need(Boolean(a), 'publish <slug>') || { verb, slug: a };
    case 'cpm':
      return need(Boolean(a), 'cpm <slug> [--json]') || { verb, slug: a, json: flagBool(flags, 'json') };
    case 'cards':
      return need(Boolean(a), 'cards <slug> [--apply] [--force]') || { verb, slug: a, apply: flagBool(flags, 'apply'), force: flagBool(flags, 'force') };
    default:
      return { error: `unknown verb "${verb}" — pa help page` };
  }
}

/** A schedule from src/pages/cpm.ts as text: `pa page cpm` and `pa plan cpm` (src/cli/plan.ts). */
function printCpm(out: (s: string) => void, title: string, c: Json) {
  const { formatHours } = require('../pages/cpm.ts');
  const hpd = c.hoursPerDay;
  const h = (x: number | null) => formatHours(x, hpd);
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
  const byCard = new Map((c.tasks || []).map((t: Json) => [t.card, t]));
  out(`  ${title} — critical path`);
  out(`  start ${when(c.start)} · now ${when(c.now)} · ${hpd} working hours per calendar day`);
  const open = (c.tasks || []).filter((t: Json) => !t.done).length;
  if (!open) out(`\n  every task is done${c.tasks.length ? ` (last closed ${when(c.finish)})` : ''}`);
  else {
    const vs = c.deadline ? `   deadline ${when(c.deadline)}   ${c.late ? `LATE by ${h(-c.marginH)}` : `${h(c.marginH)} ahead`}` : '   no deadline set';
    out(`\n  projected finish ${when(c.finish)}${vs}`);
  }
  for (const [i, p] of (c.paths || []).slice(0, 3).entries()) {
    out(`\n  ${i ? 'also critical' : 'critical path'} (${h(p.hours)}, ${p.cards.length} task${p.cards.length === 1 ? '' : 's'}${c.minFloat ? `, slack ${h(c.minFloat)}` : ''}):`);
    for (const card of p.cards) {
      const t = byCard.get(card) as Json;
      out(`    #${card} ${t.title}${t.owner ? `  (${t.owner})` : ''}  ${h(t.duration)}${t.estimateMissing ? '?' : ''}  ${when(t.esAt)} → ${when(t.efAt)}`);
    }
  }
  if ((c.paths || []).length > 3) out(`    … ${c.paths.length - 3}${c.pathsTruncated ? '+' : ''} more critical paths`);
  if ((c.missingEstimates || []).length) out(`\n  missing estimates (counted as ${h(c.defaultEstimate)}): ${c.missingEstimates.map((x: number) => `#${x}`).join(', ')}`);
  for (const cy of c.cycles || []) out(`  loop: ${cy.map((x: number) => `#${x}`).join(' → ')} (the last link is ignored)`);
  for (const g of c.ignored || []) out(`  ignored: #${g.card} after #${g.on} (${g.why})`);
  out('\n  card   status   dur     ES               EF               LS               LF               slack   free    title');
  const sorted = [...(c.tasks || [])].sort((a: Json, b: Json) => a.es - b.es || a.card - b.card);
  for (const t of sorted) {
    const mark = t.critical ? '*' : ' ';
    const cell = (s: string, n: number) => String(s).padEnd(n);
    out(`${mark} ${cell(`#${t.card}`, 6)} ${cell(t.done ? 'done' : t.status, 8)} ${cell(h(t.duration) + (t.estimateMissing ? '?' : ''), 7)} ${cell(when(t.esAt), 16)} ${cell(when(t.efAt), 16)} ${cell(when(t.lsAt), 16)} ${cell(when(t.lfAt), 16)} ${cell(t.done ? '—' : h(t.tf), 7)} ${cell(t.done ? '—' : h(t.ff), 7)} ${t.title}${t.owner ? `  (${t.owner})` : ''}`);
  }
  out('\n  * critical · ? estimate missing · times are local');
}

function make(out: (s: string) => void, fail: (s: string) => void) {
  const P = () => require('../pages/index.ts');

  function progressLine(p: Json) {
    const pr = p.progress || {};
    const doing = pr.doing && pr.doing.length ? `  working on: ${pr.doing.join(' · ')}` : '';
    return `${String(pr.percent ?? 0).padStart(3)}%  ${pr.done ?? 0}/${pr.total ?? 0}${doing}`;
  }

  async function page(args: string[], flags: Json) {
    const cmd = parse(args, flags);
    if (cmd.error) return fail(cmd.error);
    const pages = P();
    if (cmd.verb === 'list') {
      const all = await pages.list();
      if (!all.length) return out(`  no pages yet — pa page import <file.json>   (stored in ${pages.dir()})`);
      for (const p of all) {
        out(`  ${p.slug}  ${p.title}${p.error ? `  ERROR ${p.error}` : ''}`);
        if (!p.error) out(`      ${progressLine(p)}${p.publishedUrl ? `\n      published ${p.publishedUrl}` : ''}`);
      }
      return;
    }
    if (cmd.verb === 'show') {
      const r = await pages.resolved(cmd.slug);
      out(`  ${r.title}`);
      out(`  ${progressLine(r)}`);
      for (const g of r.groups) {
        out(`\n  ${g.name}  (${g.done}/${g.total}, ${g.percent}%)`);
        for (const t of g.tasks) {
          const status = t.status || t.state;
          const open = ['doing', 'next', 'blocked', 'todo'].includes(status);
          out(`    [${status.padEnd(7)}] #${t.card} ${t.title}${t.owner ? `  (${t.owner})` : ''}${t.blockedOn && open ? `  — waiting on ${t.blockedOn}` : ''}`);
          for (const l of t.links || []) out(`              ${l.label}: ${l.url}`);
        }
      }
      if (r.publish.url) out(`\n  published ${r.publish.url} (${r.publish.publishedAt})`);
      return;
    }
    if (cmd.verb === 'import') {
      const p = pages.importFile(cmd.file);
      return out(`  stored page "${p.slug}" (${(p.tasks || []).length} tasks) in ${pages.dir()} — open /pages/${p.slug} on the dashboard`);
    }
    if (cmd.verb === 'export') {
      const r = await pages.exportPage(cmd.slug, { out: cmd.out });
      return out(`  wrote ${r.file}  (${r.progress.percent}% done, snapshot ${r.hash})`);
    }
    if (cmd.verb === 'doing') {
      pages.setDoing(cmd.slug, cmd.card, cmd.on);
      return out(`  #${cmd.card} ${cmd.on ? 'is being worked on' : 'is no longer marked as worked on'}`);
    }
    if (cmd.verb === 'cpm') {
      const r = await pages.resolved(cmd.slug);
      const c = r.cpm || {};
      if (cmd.json) return out(JSON.stringify(c, null, 2));
      if (c.error) return fail(`  the critical path could not be computed: ${c.error}`);
      printCpm(out, r.title, c);
      return;
    }
    if (cmd.verb === 'cards') {
      const r = await pages.copyToCards(cmd.slug, { apply: cmd.apply, force: cmd.force });
      const did = r.cards.filter((c: Json) => c.changed || c.would);
      for (const c of r.cards) {
        if (c.changed) out(`  #${c.card} ${c.changed.map((k: string) => `${k} ${c.after[k] ?? '(none)'}`).join(' · ')}${c.kept.length ? `  (kept its own ${c.kept.join(', ')})` : ''}`);
        else if (c.would) out(`  #${c.card} would set ${c.would.map((k: string) => `${k} ${k === 'after' ? JSON.stringify(c.edit.after) : c.edit[k]}`).join(' · ')}`);
        else out(`  #${c.card} unchanged: ${c.skipped}`);
      }
      if (r.project) {
        const p = r.project;
        if (p.set) out(`  project ${p.name}: ${Object.entries(p.set).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
        else if (p.would) out(`  project ${p.name} would get ${Object.entries(p.would).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
        else out(`  project ${p.name} unchanged: ${p.skipped}`);
      }
      return out(`\n  ${did.length} card${did.length === 1 ? '' : 's'} ${r.apply ? 'changed' : 'would change'}${r.apply ? '' : ' — run again with --apply'}`);
    }
    if (cmd.verb === 'publish') {
      out('  publishing through the claude CLI (Artifact tool)…');
      const r = await pages.publish(cmd.slug);
      return out(`  published ${r.url}\n  from ${r.file}`);
    }
  }

  return { page, pages: page };
}

module.exports = { make, parse, HELP, printCpm };
