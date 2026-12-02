'use strict';

// The one Change both harnesses take (docs/native/CORE-FOUR.md, D37): {tier, model, effort, agent,
// systemPrompt, appendPrompt, maxTokens, tools: {name: bool}, permissionMode, clear}. Parsed and checked here,
// once; each harness then applies it its own way (harness/*.ts: opencode live through the plugin's steer,
// Claude Code by restart-and-resume) and checks what only it knows (a Claude model has no provider/, an
// opencode one has).
//
// As a request: a field left out keeps what the session has, `null` takes it back to the harness's default,
// `clear: true` drops every field first. A tier is its model, effort and output cap at once; any other model
// leaves the tier. `variant` is accepted for `effort` (opencode's name, and what Build's JARVIS_STEER sends).
// Pure.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Change = import('./harness/types.ts').Change;

const FIELDS = ['tier', 'model', 'effort', 'agent', 'systemPrompt', 'appendPrompt', 'maxTokens', 'tools', 'permissionMode'] as const;
const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'];
/** A tool name (opencode `bash`, Claude `WebFetch`) or a Claude permission rule (`Bash(rm:*)`): no quotes, commas or `$`. */
const TOOL_KEY = /^[A-Za-z0-9_.*:()\-/ ]{1,120}$/;

/** Pure: a tier as the Change it stands for (model, effort, output cap). */
function tierChange(t: Json): Change {
  return { tier: t.alias, model: t.model, effort: t.thinking || null, maxTokens: t.maxTokens || null };
}

/**
 * Pure: check a Change request. `stack` resolves a tier, which must run in `harness`. Returns {change} (only
 * the fields given; nulls kept, meaning "back to default") or {error}. Unknown fields are an error.
 */
function parseChange(body: Json, o: { stack?: Json | null; harness?: string | null } = {}): { change?: Change; error?: string } {
  const b: Json = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {};
  if (b.variant !== undefined && b.effort === undefined) b.effort = b.variant;
  delete b.variant;
  const unknown = Object.keys(b).filter((k) => k !== 'clear' && !(FIELDS as readonly string[]).includes(k));
  if (unknown.length) return { error: `unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}` };
  const c: Change = {};
  if (b.clear === true) c.clear = true;
  if (b.tier != null) {
    const t = ((o.stack && o.stack.tiers) || []).find((x: Json) => x.alias === String(b.tier));
    if (!t) return { error: `tier: no tier "${b.tier}" in the model stack` };
    if (o.harness && t.harness !== o.harness) return { error: `tier: ${t.alias} runs in ${t.harness}, not ${o.harness}` };
    Object.assign(c, tierChange(t));
  } else if (b.tier === null) c.tier = null;
  if (b.model !== undefined) {
    if (b.model !== null && !/^[A-Za-z0-9._\-[\]/]{1,80}$/.test(String(b.model))) return { error: 'model: letters, digits and . _ - [ ] / only' };
    c.model = b.model === null ? null : String(b.model);
    if (b.tier === undefined) c.tier = null; // another model leaves the tier it came from
  }
  if (b.effort !== undefined) {
    if (b.effort !== null && !/^[a-z0-9-]{1,20}$/.test(String(b.effort))) return { error: 'effort: a word like high' };
    c.effort = b.effort === null ? null : String(b.effort);
  }
  if (b.agent !== undefined) {
    if (b.agent !== null && !/^[A-Za-z0-9_-]{1,40}$/.test(String(b.agent))) return { error: 'agent: a name' };
    c.agent = b.agent === null ? null : String(b.agent);
  }
  if (b.systemPrompt !== undefined) {
    if (b.systemPrompt !== null && (typeof b.systemPrompt !== 'string' || b.systemPrompt.length > 200_000)) return { error: 'systemPrompt: a string up to 200,000 characters' };
    c.systemPrompt = b.systemPrompt ? b.systemPrompt : null;
  }
  if (b.appendPrompt !== undefined) {
    if (b.appendPrompt !== null && (typeof b.appendPrompt !== 'string' || b.appendPrompt.length > 50_000)) return { error: 'appendPrompt: a string up to 50,000 characters' };
    c.appendPrompt = b.appendPrompt ? b.appendPrompt : null;
  }
  if (b.maxTokens !== undefined) {
    const n = Number(b.maxTokens);
    if (b.maxTokens !== null && !(Number.isInteger(n) && n >= 256 && n <= 1_048_576)) return { error: 'maxTokens: a whole number from 256 to 1,048,576' };
    c.maxTokens = b.maxTokens === null ? null : n;
  }
  if (b.tools !== undefined) {
    if (b.tools === null) c.tools = null;
    else {
      if (typeof b.tools !== 'object' || Array.isArray(b.tools)) return { error: 'tools: {name: true|false}' };
      const t: Record<string, boolean> = {};
      const entries = Object.entries(b.tools);
      if (entries.length > 80) return { error: 'tools: at most 80 names' };
      for (const [k, v] of entries) {
        if (!TOOL_KEY.test(k) || typeof v !== 'boolean') return { error: 'tools: {name: true|false}, names like bash, WebFetch or Bash(rm:*)' };
        t[k] = v;
      }
      c.tools = Object.keys(t).length ? t : null;
    }
  }
  if (b.permissionMode !== undefined) {
    if (b.permissionMode !== null && !PERMISSION_MODES.includes(String(b.permissionMode))) return { error: `permissionMode: one of ${PERMISSION_MODES.join(', ')}` };
    c.permissionMode = b.permissionMode === null ? null : String(b.permissionMode);
  }
  return { change: c };
}

/** Pure: the fields a Change request sets or clears (not `clear`). */
function fieldsOf(c: Change): string[] {
  return Object.keys(c).filter((k) => k !== 'clear');
}

/** Pure: the state in force after a Change: nulls removed, `clear` starts from nothing. */
function mergeChange(current: Change | null, c: Change): Change {
  const next: Json = c.clear ? {} : { ...(current || {}) };
  for (const k of fieldsOf(c)) {
    const v = (c as Json)[k];
    if (v === null || v === undefined) delete next[k]; else next[k] = v;
  }
  return next as Change;
}

/** Pure: one line naming what a state sets, for the panel and the control route's answer. */
function describe(s: Change): string {
  const parts: string[] = [];
  for (const k of FIELDS) {
    const v = (s as Json)[k];
    if (v == null) continue;
    if (k === 'systemPrompt') parts.push(`own system prompt (${String(v).length} chars)`);
    else if (k === 'appendPrompt') parts.push(`appended prompt (${String(v).length} chars)`);
    else if (k === 'tools') parts.push(`tools ${Object.keys(v).filter((n) => v[n] === false).map((n) => `−${n}`).join(' ') || 'all on'}`);
    else parts.push(`${k} ${v}`);
  }
  return parts.join(' · ');
}

module.exports = { FIELDS, PERMISSION_MODES, parseChange, mergeChange, fieldsOf, tierChange, describe };
