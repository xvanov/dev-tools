'use strict';

// The core four as four markdown files (ia3-1's /context, /model-stack list, /system-prompt, /tools and its
// `core_four` tool): context.md, model.md, system-prompt.md, tools.md. Every renderer is pure over normalised
// Entries (harness/types.ts), which each harness builds from its own conversation store (harness/*.ts
// entries); files.ts assembles the four for a session.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Entry = import('./harness/types.ts').Entry;

const MSG_CHAR_CAP = 4_000; // per message in a condensed context dump (ia3-1's)
const ARG_VALUE_CAP = 80; // per tool argument value

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const int = (v: number) => Math.round(v).toLocaleString('en-US');
const usd = (v: number) => `$${v < 0.01 && v > 0 ? v.toFixed(6) : v.toFixed(4)}`;
const kb = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
const hms = (at: string | number | null) => {
  if (!at) return '';
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : d.toTimeString().slice(0, 8);
};
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… [${int(s.length - n)} more chars]` : s);

/** Pure: a tool call's arguments as one short line, `k="v", …` (each value capped). */
function argsOf(input: Json): string {
  if (!input || typeof input !== 'object') return '';
  return Object.entries(input).map(([k, v]) => {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return `${k}=${JSON.stringify(cap(String(s).replace(/\s+/g, ' '), ARG_VALUE_CAP))}`;
  }).join(', ');
}

/**
 * Pure: ia3-1's /context dump. A header (session, cwd, model, context, tokens, cost), then the numbered
 * conversation; every reply carries its own token and cost line with the running total. `prices` ($ per 1M:
 * input, output, cache_read, cache_write) splits the cost header; the total is the sum of the replies' own
 * costs (opencode: the provider's real price).
 */
function contextMd(entries: Entry[], o: { session: string; file?: string | null; cwd: string; tier: string; window: number | null; full?: boolean | undefined; prices?: Json | null }): string {
  const tot = { in: 0, out: 0, cr: 0, cw: 0, reasoning: 0 };
  let cost = 0;
  let ctx = 0;
  let calls = 0;
  let msgs = 0;
  for (const e of entries) {
    if (e.role !== 'compaction') msgs++;
    calls += e.tools.length;
    if (!e.usage) continue;
    tot.in += e.usage.in; tot.out += e.usage.out; tot.cr += e.usage.cr; tot.cw += e.usage.cw; tot.reasoning += e.usage.reasoning;
    cost += e.cost;
    ctx = e.usage.in + e.usage.cr + e.usage.cw;
  }
  const p = o.prices || null;
  const split = p ? `in ${usd((tot.in * num(p.input)) / 1e6)} | out ${usd(((tot.out + tot.reasoning) * num(p.output)) / 1e6)} | cache ${usd((tot.cr * num(p.cache_read) + tot.cw * num(p.cache_write)) / 1e6)} | ` : '';
  const head = [
    `- session | ${o.session}${o.file ? ` | ${o.file}` : ''}`,
    `- cwd     | ${o.cwd}`,
    `- model   | ${o.tier}`,
    `- context | ${int(ctx)}${o.window ? ` / ${int(o.window)} tokens (${((100 * ctx) / o.window).toFixed(1)}%)` : ' tokens'} | ${entries.length} entries | ${msgs} messages | ${calls} tool calls`,
    `- tokens  | in ${int(tot.in)} | out ${int(tot.out)} | cache r ${int(tot.cr)} w ${int(tot.cw)} | reasoning ${int(tot.reasoning)}`,
    `- cost    | ${split}total ${usd(cost)}`,
  ];
  const body: string[] = [];
  let running = 0;
  entries.forEach((e, i) => {
    const n = i + 1;
    if (e.role === 'compaction') { body.push(`## ${n} | compaction | ${hms(e.at)}\n\n⟨compacted${e.tokens ? ` ${int(e.tokens)} tokens` : ''}⟩`); return; }
    const lines = [`## ${n} | ${e.role} | ${hms(e.at)}`];
    if (e.usage) {
      running += e.cost;
      lines.push(`\`in ${int(e.usage.in)} | out ${int(e.usage.out)} | cache r ${int(e.usage.cr)} w ${int(e.usage.cw)}${e.usage.reasoning || e.thinking ? ` | reasoning ${int(e.usage.reasoning || e.thinking)}` : ''} | cost ${usd(e.cost)} | running ${usd(running)}\``);
    }
    const text = o.full ? e.text.trim() : cap(e.text.trim(), MSG_CHAR_CAP);
    if (text) lines.push(text);
    if (e.thinking && !e.usage?.reasoning) lines.push(`[thinking: ${int(e.thinking)} tokens]`);
    if (e.tools.length) lines.push(e.tools.map((t) => `    → ${t.name}(${t.args}) ⇒ ${t.ok === null ? 'pending' : t.ok ? 'ok' : 'error'} | ${kb(t.size)}`).join('\n'));
    body.push(lines.join('\n\n'));
  });
  return `${head.join('\n')}\n\n${body.join('\n\n')}\n`;
}

/** Pure: ia3-1's `/model-stack list`: one row per tier, ✦ on the active one, real names only when `reveal`. */
function modelMd(stack: Json, active: { model: string | null; tier: string | null; effort: string | null; harness: string }, reveal = true): string {
  const tiers: Json[] = stack.tiers || [];
  const hit = tiers.find((t) => (active.tier ? t.alias === active.tier : t.harness === active.harness && t.model === active.model));
  const lines = [
    `- active  | ${hit ? `${hit.label} (${hit.alias})` : `${active.model || 'unknown'} (not in stack)`}${active.effort ? ` | thinking ${active.effort}` : ''}`,
    `- model   | ${active.model || 'unknown'}`,
    `- harness | ${active.harness}`,
    `- stack   | ${stack.file || 'none'}${stack.default ? ` | default ${stack.default}` : ''}`,
    '',
  ];
  for (const t of tiers) {
    const price = t.cost_in != null ? `$${t.cost_in}/in $${t.cost_out}/out` : 'price ?';
    const ctx = t.context ? `${t.context >= 1e6 ? `${+(t.context / 1e6).toFixed(1)}M` : `${Math.round(t.context / 1000)}K`} Ctx` : '? Ctx';
    lines.push(`${t === hit ? '✦' : ' '} ${String(t.label).padEnd(30)} | ${t.perf != null ? `${t.perf} Perf` : '— Perf'} | ${price} | ${ctx} | ${t.harness}${reveal ? ` | ${t.model}` : ''}${t.thinking ? ` | thinking ${t.thinking}` : ''}${t.maxTokens ? ` | max ${int(t.maxTokens)}` : ''}${t.available === false ? ' | unavailable' : ''}${t.note ? ` — ${t.note}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Pure: ia3-1's /system-prompt: size, working directory and mode, then the prompt verbatim, fenced. */
/**
 * Pure: why there is no captured prompt or tool list. `capturing` false: the live session was started without
 * the capture proxy (before it existed, or with TERMHUB_CORE_FOUR=off), so nothing will ever be recorded until
 * it is restarted; otherwise it is simply waiting for its first model call.
 */
function notCaptured(capturing: boolean | null | undefined): string {
  return capturing === false
    ? "not captured: this session was started without Jarvis's capture (before it existed, or with it off), so its prompt and tools are never recorded. Use \"Restart to capture\" in the core-four panel: Claude Code restarts and resumes this same conversation"
    : "not captured yet: it is recorded on the agent's next model call (send it a message, then download again)";
}

function systemPromptMd(d: Json | null, o: { cwd: string; agent?: string | null; capturing?: boolean | null }): string {
  if (!d) return `- prompt  | ${notCaptured(o.capturing)}\n- cwd     | ${o.cwd}\n`;
  const sys = String(d.system || '');
  const mode = d.prompt_mode === 'override' ? 'full override' : d.prompt_mode === 'append' ? 'default + appended' : d.prompt_mode === 'default' ? 'default' : 'unknown';
  const fence = sys.includes('```') ? '````' : '```';
  return [
    `- size    | ${int(sys.length)} chars | ≈${int(sys.length / 4)} tokens | ${sys.split('\n').length} lines`,
    `- cwd     | ${o.cwd}`,
    `- mode    | ${mode}`,
    `- agent   | ${d.agent || o.agent || 'main'} | ${d.model || ''}`,
    '',
    '---',
    '',
    `${fence}markdown`,
    sys,
    fence,
    '',
  ].join('\n');
}

/** Pure: ia3-1's /tools: every tool offered on the agent's latest call as TypeScript declarations. */
function toolsMd(d: Json | null, o: { used?: Record<string, number>; disabled?: string[] | undefined; capturing?: boolean | null }): string {
  if (!d) {
    // The transcript still says which tools were *used*, just not the full list offered.
    const used = Object.entries(o.used || {}).sort((a, b) => b[1] - a[1]);
    return `- tools   | ${notCaptured(o.capturing)}\n${used.length ? `- used    | ${used.map(([n, c]) => `${n} ×${c}`).join(', ')} (from the transcript)\n` : ''}`;
  }
  const used = o.used || {};
  const names: string[] = d.tool_names || [];
  return [
    `- offered | ${names.length} tools | ≈${int(num(d.tools_tokens_est))} tokens of definitions`,
    `- used    | ${Object.keys(used).length ? Object.entries(used).map(([k, v]) => `${k} ×${v}`).join(', ') : 'none yet'}`,
    ...(o.disabled && o.disabled.length ? [`- off     | ${o.disabled.join(', ')}`] : []),
    '',
    '```ts',
    String(d.tools_ts || '').trim(),
    '```',
    '',
  ].join('\n');
}

/** Pure: ia3-1's model line for the context header: `LIGHT (C) | perf 58 | 1M ctx | thinking low`, or the model `(not in stack)`. */
function tierLine(stack: Json, model: string | null, harness: string, tierAlias: string | null, effort: string | null, window: number | null): string {
  const t = (stack.tiers || []).find((x: Json) => (tierAlias ? x.alias === tierAlias : x.harness === harness && x.model === model));
  const ctx = window ? `${window >= 1e6 ? `${+(window / 1e6).toFixed(1)}M` : `${Math.round(window / 1000)}K`} ctx` : null;
  return [t ? t.label : `${model || 'unknown'} (not in stack)`, t && t.perf != null ? `perf ${t.perf}` : null, ctx, effort ? `thinking ${effort}` : null].filter(Boolean).join(' | ');
}

module.exports = { argsOf, contextMd, modelMd, systemPromptMd, toolsMd, tierLine, MSG_CHAR_CAP };
