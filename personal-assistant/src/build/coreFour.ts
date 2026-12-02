'use strict';

// The core four of a Build run — context, model, prompt, tools — as observed, not as configured
// (docs/native/CORE-FOUR.md, D34). Build is the out-loop agent: here we only look; what the run
// launches with is set by its profile (src/build/profiles.ts).
//
// The source is termhub: GET /api/sessions/<session_id>/core-four on the run's machine
// (termhub/lib/coreFour.ts). Its sessiond proxies the run's API calls, so it has the system prompt
// and tool list exactly as sent, per request model/effort/usage/speed, and the transcript tally.
// It answers from its saved capture after the session closed, for 30 days.
//
//   view(run, variant?)      the termhub view (or one variant in full), null when termhub has none
//   snapshot(run, track, dir) at the end of a run (track.ts archive): <dir>/core-four/ gets
//                            context.md, model.md, system-prompt.md, tools.md (after ia3-1's
//                            auto-dump) and capture.json, so the four outlive termhub's 30 days and
//                            feed the profile eval.
//   render*                  pure: the markdown files.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const path = require('path');
const { logger } = require('../log.ts');

const log = logger('build');

/** The termhub view of a run's session, or one variant in full; null when termhub has nothing (old termhub, no session). */
async function view(run: Row, variant: string | null = null): Promise<Json | null> {
  if (!run || !run.session_id) return null;
  const hub = require('../dispatch/termhub.ts').forMachine(run.machine);
  const q = variant ? `?variant=${encodeURIComponent(variant)}` : '';
  try {
    return await hub.api(`/api/sessions/${encodeURIComponent(String(run.session_id))}/core-four${q}`, { timeoutMs: 8_000 });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status !== 404) log.warn('core four: termhub did not answer', { run: run.id, message: (err as Error).message });
    return null;
  }
}

const k = (v: unknown) => {
  const x = Number(v) || 0;
  return x >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `${Math.round(x / 1e3)}k` : String(x);
};
const usd = (v: unknown) => `$${(Number(v) || 0).toFixed(4)}`;

/** Pure: context.md — an accounting header, then each reply with its own usage line (ia3-1's /context shape). */
function renderContext(run: Row, track: Json | null, v: Json | null): string {
  const t = v?.transcript || null;
  const ctx = t?.context || track?.context || {};
  const tot = t?.totals || track?.totals || {};
  const comp: Json[] = t?.compactions || track?.context?.compactions || [];
  const lines = [
    `# Run ${run.id} · context`,
    '',
    `- task    | ${String(run.task || '').replace(/\s+/g, ' ').slice(0, 200)}`,
    `- model   | ${ctx.model || t?.model || run.model || 'unknown'} | profile ${run.profile || '—'} | effort ${run.effort || '—'}`,
    `- context | ${k(ctx.tokens)} / ${k(ctx.window)} tokens (${ctx.pct ?? '—'}%)`,
    `- tokens  | in ${k(tot.in)} | out ${k(tot.out)} | cache r ${k(tot.cache_read)} w ${k(tot.cache_write)}`,
    `- cost    | ${usd(tot.cost_usd ?? track?.totals?.cost_usd)} (API list prices; notional on the subscription)`,
    `- compactions | ${comp.length ? comp.map((c) => `${c.at} ${c.trigger} ${k(c.pre)}→${k(c.post)}`).join('; ') : 'none'}`,
  ];
  const turns: Json[] = t?.turns || [];
  if (turns.length) {
    lines.push('', `## Replies (last ${turns.length})`, '');
    let running = 0;
    for (const x of turns) {
      running += Number(x.cost_usd) || 0;
      lines.push(`### ${x.at || ''} · ${x.model || ''}`, `\`in ${k(x.in)} | out ${k(x.out)} | cache r ${k(x.cache_read)} w ${k(x.cache_write)} | ctx ${k(x.context)} | ${usd(x.cost_usd)} | running ${usd(running)}\``, '');
      if (x.text) lines.push(String(x.text), '');
      if (x.tools?.length) lines.push(`→ ${x.tools.join(', ')}`, '');
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Pure: model.md — what ran, per agent variant, with request-level speed. */
function renderModel(run: Row, track: Json | null, v: Json | null): string {
  const c = v?.capture || null;
  const last = c?.last || {};
  const lines = [
    `# Run ${run.id} · model`,
    '',
    `- asked   | ${run.model || '—'} (profile ${run.profile || '—'}, effort ${run.effort || '—'}, permission mode ${run.permission_mode || 'bypass'})`,
    `- ran     | ${last.model || v?.transcript?.model || track?.context?.model || 'unknown'} · effort ${last.effort || 'not captured'} · thinking ${last.thinking || '—'}`,
    `- speed   | ${c?.tps ? `${c.tps} output tokens/s average` : '—'} over ${c?.count ?? 0} captured requests`,
  ];
  if (c?.variants?.length) {
    lines.push('', '## Agents', '', '| tools | model | requests | prompt starts |', '|---|---|---|---|');
    for (const x of c.variants) lines.push(`| ${x.tools} | ${x.model || '—'} | ${x.count} | ${String(x.preview || '').replace(/\|/g, '/').slice(0, 80)} |`);
  }
  const agents: Json[] = track?.agents || [];
  if (agents.length > 1) {
    lines.push('', '## Subagents (from the transcripts)', '');
    for (const a of agents) lines.push(`- ${a.kind} ${a.type || ''}: ${a.model || '—'} · ${usd(a.cost_usd)} · ${a.call_count} tool calls`);
  }
  return `${lines.join('\n')}\n`;
}

/** Pure: system-prompt.md — the main agent's prompt verbatim, fenced. */
function renderPrompt(run: Row, d: Json | null): string {
  if (!d) return `# Run ${run.id} · system prompt\n\nNot captured (the run's termhub did not proxy it).\n`;
  return `# Run ${run.id} · system prompt\n\n- size | ${Number(d.system_chars).toLocaleString('en-US')} chars | ≈${k(d.system_tokens_est)} tokens\n- model | ${d.model || '—'}\n\n\`\`\`\`markdown\n${d.system}\n\`\`\`\`\n`;
}

/** Pure: tools.md — the main agent's offered tools as TypeScript declarations, with what was used. */
function renderTools(run: Row, d: Json | null, track: Json | null): string {
  const used: Json = {};
  for (const a of track?.agents || []) for (const [name, n] of Object.entries(a.by_name || {})) used[name] = (used[name] || 0) + Number(n);
  const usedLine = Object.keys(used).length ? Object.entries(used).map(([n, c]) => `${n} ×${c}`).join(', ') : 'none';
  if (!d) return `# Run ${run.id} · tools\n\n- used | ${usedLine}\n\nOffered tools not captured.\n`;
  return `# Run ${run.id} · tools\n\n- offered | ${d.tool_names.length} (≈${k(d.tools_tokens_est)} tokens of definitions)\n- used    | ${usedLine}\n\n\`\`\`ts\n${d.tools_ts}\n\`\`\`\n`;
}

/** At the end of a run: write the four into the run folder. Never throws; a missing capture still writes what the transcript knows. */
async function snapshot(run: Row, track: Json | null, dir: string): Promise<string | null> {
  try {
    const v = await view(run);
    const main = v?.capture?.main ? await view(run, v.capture.main) : null;
    const out = path.join(dir, 'core-four');
    fs.mkdirSync(out, { recursive: true });
    // An opencode run: termhub renders the four from opencode's store and the plugin's capture (lib/coreFourDump.ts).
    const ses = String(run.claude_session || '');
    if (require('./harness.ts').harnessOf(run) === 'opencode' && ses.startsWith('ses_') && run.session_id) {
      const hub = require('../dispatch/termhub.ts').forMachine(run.machine);
      const q = `opencode=${encodeURIComponent(ses)}&capture=${encodeURIComponent(String(run.session_id))}&cwd=${encodeURIComponent(String(run.cwd || ''))}`;
      const got = await hub.api(`/api/core-four/dump?${q}`, { timeoutMs: 90_000 }).catch((err: Error) => { log.warn('core four: termhub could not render the opencode run', { run: run.id, message: err.message }); return null; });
      if (got?.files) {
        for (const name of ['context.md', 'model.md', 'system-prompt.md', 'tools.md']) if (typeof got.files[name] === 'string') fs.writeFileSync(path.join(out, name), got.files[name]);
        if (v?.capture) fs.writeFileSync(path.join(out, 'capture.json'), JSON.stringify({ capture: v.capture, main }, null, 2));
        return out;
      }
    }
    fs.writeFileSync(path.join(out, 'context.md'), renderContext(run, track, v));
    fs.writeFileSync(path.join(out, 'model.md'), renderModel(run, track, v));
    fs.writeFileSync(path.join(out, 'system-prompt.md'), renderPrompt(run, main));
    fs.writeFileSync(path.join(out, 'tools.md'), renderTools(run, main, track));
    if (v?.capture) fs.writeFileSync(path.join(out, 'capture.json'), JSON.stringify({ capture: v.capture, main }, null, 2));
    return out;
  } catch (err) {
    log.warn('core four: could not write the snapshot', { run: run.id, message: (err as Error).message });
    return null;
  }
}

module.exports = { view, snapshot, renderContext, renderModel, renderPrompt, renderTools };
