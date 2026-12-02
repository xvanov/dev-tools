'use strict';

// The core four as four markdown files (ia3-1's /context, /model-stack list, /system-prompt, /tools and
// its `core_four` tool), for any termhub agent session: context.md, model.md, system-prompt.md, tools.md.
// Served by sessiond (GET /api/sessions/:id/core-four/dump, the panel's Copy and Download; GET
// /cf/<id>/_dump, the opencode plugin's core_four tool) and fetched by Build for a run's archive.
//
// Every renderer is pure over a normalised conversation:
//   Entry = { role: 'user' | 'assistant' | 'compaction', at, text, thinking (tokens), tools: [{name, args,
//             ok, size}], usage: {in, out, cr, cw, reasoning}, cost, model }
// built from opencode's messages (API or `opencode export`) or Claude Code's transcript (JSONL).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./types.ts').Json;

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

interface Usage { in: number; out: number; cr: number; cw: number; reasoning: number }
interface Entry { role: 'user' | 'assistant' | 'compaction'; at: string | number | null; text: string; thinking: number; tools: Array<{ name: string; args: string; ok: boolean | null; size: number }>; usage: Usage | null; cost: number; model: string | null; tokens?: number }

function argsOf(input: Json): string {
  if (!input || typeof input !== 'object') return '';
  return Object.entries(input).map(([k, v]) => {
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    return `${k}=${JSON.stringify(cap(String(s).replace(/\s+/g, ' '), ARG_VALUE_CAP))}`;
  }).join(', ');
}

/** Pure: opencode messages ([{info, parts}], from GET /session/:id/message or `opencode export`) as entries. */
function fromOpencode(messages: Json[]): Entry[] {
  const out: Entry[] = [];
  for (const m of messages || []) {
    const info = m.info || {};
    const parts: Json[] = m.parts || [];
    for (const p of parts) if (p.type === 'compaction') out.push({ role: 'compaction', at: info.time?.created || null, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: null });
    if (info.role === 'user') {
      const text = parts.filter((p) => p.type === 'text' && !p.synthetic).map((p) => String(p.text || '')).join('\n\n')
        + parts.filter((p) => p.type === 'file').map((p) => (/^image\//.test(String(p.mime || '')) ? '\n[image]' : `\n[file ${p.filename || p.url || ''}]`)).join('');
      if (text.trim()) out.push({ role: 'user', at: info.time?.created || null, text, thinking: 0, tools: [], usage: null, cost: 0, model: null });
      continue;
    }
    if (info.role !== 'assistant') continue;
    const t = info.tokens || {};
    out.push({
      role: 'assistant', at: info.time?.created || null, model: info.modelID ? `${info.providerID}/${info.modelID}` : null,
      text: parts.filter((p) => p.type === 'text').map((p) => String(p.text || '')).join('\n\n'),
      thinking: num(t.reasoning),
      tools: parts.filter((p) => p.type === 'tool').map((p) => ({
        name: String(p.tool), args: argsOf(p.state?.input), ok: p.state?.status === 'completed' ? true : p.state?.status === 'error' ? false : null,
        size: String(p.state?.output ?? p.state?.error ?? '').length,
      })),
      usage: { in: num(t.input), out: num(t.output), cr: num(t.cache?.read), cw: num(t.cache?.write), reasoning: num(t.reasoning) },
      cost: num(info.cost),
    });
  }
  return out;
}

/** Pure: a Claude Code transcript (JSONL) as entries; `costOf(usage, model)` prices a reply (lib/coreFour.ts). */
function fromClaude(text: string, costOf: (u: Json, model: string | null) => number): Entry[] {
  const out: Entry[] = [];
  const byMsg = new Map<string, Entry>();
  const byTool = new Map<string, Entry['tools'][number]>();
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let o: Json;
    try { o = JSON.parse(line); } catch { continue; }
    const at = o.timestamp || null;
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      out.push({ role: 'compaction', at, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: null, tokens: num(o.compactMetadata?.preTokens) });
      continue;
    }
    const m = o.message;
    if (!m || typeof m !== 'object' || o.isMeta) continue;
    if (o.type === 'user') {
      if (typeof m.content === 'string') { out.push({ role: 'user', at, text: m.content, thinking: 0, tools: [], usage: null, cost: 0, model: null }); continue; }
      const texts: string[] = [];
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === 'text') texts.push(String(c.text || ''));
        else if (c?.type === 'image') texts.push('[image]');
        else if (c?.type === 'tool_result') {
          const call = byTool.get(c.tool_use_id);
          if (call) { call.ok = !c.is_error; call.size = (typeof c.content === 'string' ? c.content : JSON.stringify(c.content || '')).length; }
        }
      }
      if (texts.join('').trim()) out.push({ role: 'user', at, text: texts.join('\n\n'), thinking: 0, tools: [], usage: null, cost: 0, model: null });
      continue;
    }
    if (o.type !== 'assistant') continue;
    const id = String(m.id || `${at}`);
    let e = byMsg.get(id);
    if (!e) { e = { role: 'assistant', at, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: m.model || null }; byMsg.set(id, e); out.push(e); }
    for (const c of Array.isArray(m.content) ? m.content : []) {
      if (c?.type === 'text') e.text += (e.text ? '\n\n' : '') + String(c.text || '');
      else if (c?.type === 'thinking') e.thinking += Math.round(String(c.thinking || '').length / 4);
      else if (c?.type === 'tool_use') { const call = { name: String(c.name), args: argsOf(c.input), ok: null, size: 0 }; byTool.set(c.id, call); e.tools.push(call); }
    }
    if (m.usage) {
      const u = m.usage;
      e.usage = { in: num(u.input_tokens), out: num(u.output_tokens), cr: num(u.cache_read_input_tokens), cw: num(u.cache_creation_input_tokens), reasoning: 0 };
      e.cost = costOf(u, m.model || null);
    }
  }
  return out;
}

/**
 * Pure: ia3-1's /context dump. A seven-line header (session, cwd, model, context, tokens, cost), then the
 * numbered conversation; every reply carries its own token and cost line with the running total.
 * `prices` ($ per 1M: in, out, cache_read, cache_write) splits the cost header; the total is the sum of
 * the replies' own costs (opencode: the provider's real price).
 */
function contextMd(entries: Entry[], o: { session: string; file?: string | null; cwd: string; tier: string; window: number | null; full?: boolean | undefined; prices?: Json | null }): string {
  const tot: Usage = { in: 0, out: 0, cr: 0, cw: 0, reasoning: 0 };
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
function systemPromptMd(d: Json | null, o: { cwd: string; agent?: string | null }): string {
  if (!d) return `- prompt  | not captured yet (it is recorded on the agent's first model call)\n- cwd     | ${o.cwd}\n`;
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
function toolsMd(d: Json | null, o: { used?: Record<string, number>; disabled?: string[] | undefined }): string {
  if (!d) return '- tools   | not captured yet\n';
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

/**
 * The four files of one session. `capture` is the termhub session id the prompt and tools were recorded
 * under; for opencode, `port` reads the live API and, without it, `opencode export` reads the stored
 * session (a Build run after its terminal closed); for claude, `transcript` is the JSONL file.
 */
async function files(o: { harness: string; capture: string; cwd: string; agentSessionId?: string | null; port?: number | null; transcript?: string | null; tier?: string | null; disabled?: string[]; full?: boolean; reveal?: boolean }): Promise<Record<string, string>> {
  const fs = require('fs');
  const coreFour = require('./coreFour.ts');
  const oc = require('./coreFourOpencode.ts');
  const stack = await oc.resolveStack(o.port || null);
  const cap = coreFour.captureView(o.capture);
  const main = cap && cap.main ? coreFour.variantDetail(o.capture, cap.main) : null;
  let entries: Entry[] = [];
  let model: string | null = main?.model || null;
  let effort: string | null = cap?.last?.effort || null;
  let window: number | null = null;
  let prices: Json | null = null;
  let file: string | null = null;
  if (o.harness === 'opencode' && o.agentSessionId) {
    let info: Json | null = null;
    let msgs: Json[] = [];
    if (o.port) {
      info = await oc.request(o.port, 'GET', `/session/${encodeURIComponent(o.agentSessionId)}`, null).catch(() => null);
      msgs = await oc.request(o.port, 'GET', `/session/${encodeURIComponent(o.agentSessionId)}/message`, null, 30_000).catch(() => []);
    }
    if (!info) {
      const ex = await oc.exportSession(o.agentSessionId).catch(() => null);
      info = ex?.info || null;
      msgs = ex?.messages || [];
    }
    entries = fromOpencode(Array.isArray(msgs) ? msgs : []);
    const last = [...entries].reverse().find((e) => e.model);
    model = last?.model || (info?.model ? `${info.model.providerID}/${info.model.id}` : model);
    effort = info?.model?.variant && info.model.variant !== 'default' ? info.model.variant : effort;
    const reg = await oc.registry(o.port || null).catch(() => null);
    const m = reg && model ? reg.get(model) : null;
    window = m?.limit?.context || null;
    prices = m?.cost ? { input: m.cost.input, output: m.cost.output, cache_read: m.cost.cache_read ?? m.cost.cache?.read, cache_write: m.cost.cache_write ?? m.cost.cache?.write } : null;
    file = `opencode ${o.agentSessionId}`;
  } else if (o.harness === 'claude' && o.transcript) {
    let text = '';
    try { text = fs.readFileSync(o.transcript, 'utf8'); } catch { /* not written yet */ }
    const usage = (u: Json) => ({ in: num(u.input_tokens), out: num(u.output_tokens), cr: num(u.cache_read_input_tokens), cw5: num(u.cache_creation_input_tokens), cw1: 0 });
    entries = fromClaude(text, (u, m) => coreFour.costOf(usage(u), m || model));
    const last = [...entries].reverse().find((e) => e.model);
    model = last?.model || model;
    window = coreFour.windowOf(model);
    file = o.transcript;
  }
  const used: Record<string, number> = {};
  for (const e of entries) for (const t of e.tools) used[t.name] = (used[t.name] || 0) + 1;
  return {
    'context.md': contextMd(entries, { session: o.agentSessionId || o.capture, file, cwd: o.cwd, tier: tierLine(stack, model, o.harness, o.tier || null, effort, window), window, full: o.full, prices }),
    'model.md': modelMd(stack, { model, tier: o.tier || null, effort, harness: o.harness }, o.reveal !== false),
    'system-prompt.md': systemPromptMd(main, { cwd: o.cwd }),
    'tools.md': toolsMd(main, { used, disabled: o.disabled }),
  };
}

module.exports = { fromOpencode, fromClaude, contextMd, modelMd, systemPromptMd, toolsMd, tierLine, files, MSG_CHAR_CAP };
