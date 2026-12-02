'use strict';

// The request summary every wire format produces (wire/anthropic.ts, wire/openai.ts), in one shape for the
// capture store (capture.ts record): model, effort, thinking, max tokens, message count, the system prompt
// verbatim, the tools as Anthropic-style {name, description, input_schema}, sizes, and the variant hash. Pure.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../harness/types.ts').Json;

const crypto = require('crypto');

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

/** Pure: a message content (a string, or an array of blocks with `text`) as its text. */
function textOf(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => (b && typeof b === 'object' && typeof (b as Json).text === 'string' ? (b as Json).text : '')).join('');
  return '';
}

/** Pure: a message's size in characters, as sent (a string's length, else its JSON). */
const charsOf = (content: unknown): number => (typeof content === 'string' ? content.length : JSON.stringify(content || '').length);

/**
 * Pure: the summary of one call. `variant` = hash of system + tools: the same agent sends the same pair every
 * turn, so a session has a handful of variants, not one per request.
 */
function summary(o: { model: unknown; effort: unknown; thinking: unknown; maxTokens: unknown; system: string[]; tools: Json[]; messages: unknown[] }): Json {
  const sysText = o.system.join('\n');
  const toolsText = JSON.stringify(o.tools);
  let msgChars = 0;
  for (const m of o.messages) msgChars += charsOf(m && typeof m === 'object' ? (m as Json).content : m);
  return {
    model: o.model || null,
    effort: o.effort || null,
    thinking: o.thinking || null,
    max_tokens: o.maxTokens || null,
    messages: o.messages.length,
    variant: sha(`${sysText}\u0000${toolsText}`),
    system: o.system,
    tools: o.tools,
    tool_names: o.tools.map((x: Json) => String(x.name || x.type || '?')),
    chars: { system: sysText.length, tools: toolsText.length, messages: msgChars },
  };
}

module.exports = { summary, textOf, sha };
