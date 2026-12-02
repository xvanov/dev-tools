'use strict';

// The model stack (termhub/model-stack.json, overridable at <termhub data>/model-stack.json): ia3-1's tiers —
// a label and a measured trade-off instead of a brand name — across both harnesses. A tier names a harness
// (claude | opencode), a model, a thinking level and an output cap; price and context come from a registry
// (opencode's, harness/opencode.ts registry) or, for Claude tiers, the list prices below. `default` is the tier
// a new opencode session starts on when its command names no model. `equivalents` maps a Claude alias to the
// opencode provider/model that stands in for it (Build maps Claude subagent models in opencode runs with it).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;

const fs = require('fs');
const path = require('path');
const { dataDir } = require('../paths.ts');

/** Claude list prices ($ per 1M in / out) for tiers opencode's registry does not know. */
const CLAUDE: Record<string, { name: string; in: number; out: number; context: number }> = {
  haiku: { name: 'Claude Haiku 5.5', in: 1, out: 5, context: 1_000_000 },
  sonnet: { name: 'Claude Sonnet 5.5', in: 3, out: 15, context: 1_000_000 },
  opus: { name: 'Claude Opus 5.5', in: 5, out: 25, context: 1_000_000 },
  'claude-fable-5-2': { name: 'Claude Fable 5.2', in: 10, out: 50, context: 1_000_000 },
};
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const PROVIDER_MODEL = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._\-/]+$/;

/** Pure: a parsed stack file as the stack: invalid rows dropped with a reason. */
function checkStack(raw: Json, file: string | null): Json {
  const tiers: Json[] = [];
  const skipped: string[] = [];
  for (const t of Array.isArray(raw.tiers) ? raw.tiers : []) {
    if (!t || !/^[a-z0-9-]{1,40}$/.test(String(t.alias || ''))) { skipped.push(`bad alias ${JSON.stringify(t && t.alias)}`); continue; }
    if (t.harness !== 'claude' && t.harness !== 'opencode') { skipped.push(`${t.alias}: harness must be claude or opencode`); continue; }
    if (!/^[A-Za-z0-9._\-[\]/]{1,80}$/.test(String(t.model || ''))) { skipped.push(`${t.alias}: bad model`); continue; }
    if (t.harness === 'opencode' && !String(t.model).includes('/')) { skipped.push(`${t.alias}: opencode models are provider/model`); continue; }
    const thinking = t.thinking || t.variant || null;
    if (thinking && !/^[a-z0-9-]{1,20}$/.test(String(thinking))) { skipped.push(`${t.alias}: bad thinking`); continue; }
    const maxTokens = t.maxTokens == null ? null : Number(t.maxTokens);
    if (maxTokens != null && !(Number.isInteger(maxTokens) && maxTokens >= 256)) { skipped.push(`${t.alias}: bad maxTokens`); continue; }
    tiers.push({ alias: t.alias, label: t.label || t.alias, harness: t.harness, model: t.model, thinking, variant: thinking, maxTokens, perf: Number.isFinite(t.perf) ? t.perf : null, note: t.note || '' });
  }
  const def = typeof raw.default === 'string' && tiers.some((t) => t.alias === raw.default) ? raw.default : null;
  if (raw.default && !def) skipped.push(`default: no tier "${raw.default}"`);
  const equivalents: Record<string, string> = {};
  const eq = raw.equivalents && typeof raw.equivalents === 'object' && !Array.isArray(raw.equivalents) ? raw.equivalents : {};
  for (const [k, v] of Object.entries(eq)) {
    if (!/^[a-z0-9-]{1,40}$/.test(k)) { skipped.push(`equivalents: bad alias ${JSON.stringify(k)}`); continue; }
    if (typeof v !== 'string' || !PROVIDER_MODEL.test(v) || v.length > 120) { skipped.push(`equivalents.${k}: must be provider/model`); continue; }
    equivalents[k] = v;
  }
  return { file, tiers, skipped, default: def, equivalents };
}

/** The stack file: <termhub data>/model-stack.json when present, else the one in the repo. */
function loadStack(): Json {
  const candidates = [path.join(dataDir(), 'model-stack.json'), path.join(__dirname, '..', '..', 'model-stack.json')];
  for (const file of candidates) {
    let raw: Json;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    return checkStack(raw, file);
  }
  return { file: null, tiers: [], skipped: ['no model-stack.json'], default: null, equivalents: {} };
}

/** The tier a new session of `harness` starts on (the stack's default, when it runs there), or null. */
function defaultTier(stack: Json, harness: string): Json | null {
  if (!stack.default) return null;
  const t = (stack.tiers || []).find((x: Json) => x.alias === stack.default);
  return t && t.harness === harness ? t : null;
}

/**
 * Pure: the stack with price, context and availability filled in from `reg` (provider/model → {name, cost,
 * limit, variants}; null when no registry could be read: opencode tiers then show no price).
 */
function resolveStack(stack: Json, reg: Map<string, Json> | null): Json {
  const top = Math.max(1, ...stack.tiers.map((t: Json) => t.perf || 0));
  const tiers = stack.tiers.map((t: Json) => {
    const out = { ...t, perf: t.perf != null ? Math.round((100 * t.perf) / top) : null, name: t.model, cost_in: null as number | null, cost_out: null as number | null, context: null as number | null, variants: [] as string[], available: null as boolean | null, why: null as string | null, default: t.alias === stack.default };
    if (t.harness === 'claude') {
      const c = CLAUDE[t.model];
      if (c) Object.assign(out, { name: c.name, cost_in: c.in, cost_out: c.out, context: c.context, variants: CLAUDE_EFFORTS, available: true });
    } else if (reg) {
      const m = reg.get(t.model);
      if (m) Object.assign(out, { name: m.name, cost_in: m.cost?.input ?? null, cost_out: m.cost?.output ?? null, context: m.limit?.context ?? null, variants: m.variants, available: true });
      else {
        out.available = false;
        const provider = String(t.model).split('/')[0];
        out.why = provider === 'openrouter' ? 'no OpenRouter key: set OPENROUTER_KEY in the repo .env, then start a new session' : `opencode does not offer ${t.model} (no key for ${provider}, or a wrong id)`;
      }
    }
    return out;
  });
  return { ...stack, tiers };
}

/** Pure: the tier a model belongs to (by alias when known, else the first tier of that harness and model). */
function tierOf(stack: Json, harness: string, model: string | null, alias: string | null = null, effort: string | null = null): Json | null {
  const tiers: Json[] = stack.tiers || [];
  if (alias) return tiers.find((t) => t.alias === alias) || null;
  if (!model) return null;
  const same = tiers.filter((t) => t.harness === harness && t.model === model);
  return same.find((t) => !effort || t.thinking === effort) || same[0] || null;
}

module.exports = { loadStack, checkStack, resolveStack, defaultTier, tierOf, CLAUDE, CLAUDE_EFFORTS, PROVIDER_MODEL };
