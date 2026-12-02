'use strict';

// The four files (context.md, model.md, system-prompt.md, tools.md) of one session, live or closed, through
// its harness: the harness gives the conversation as Entries (harness/*.ts entries), the capture store gives
// the main agent's prompt and tools, the stack gives the tiers; render.ts writes the markdown.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;
type Harness = import('./harness/types.ts').Harness;
type Source = import('./harness/types.ts').Source;

const capture = require('./capture.ts');
const render = require('./render.ts');

/**
 * The four files. `tier` and `disabled` are the Change in force (the active tier, tools switched off);
 * `stackFor(port)` resolves the model stack against a price registry (a live opencode API's, or none).
 */
async function files(h: Harness, src: Source, o: { tier?: string | null; disabled?: string[]; full?: boolean; reveal?: boolean }, stackFor: (port: number | null) => Promise<Json>): Promise<Record<string, string>> {
  const cap = capture.captureView(src.capture);
  const main = cap && cap.main ? capture.variantDetail(src.capture, cap.main) : null;
  const conv = await h.entries(src);
  const stack = await stackFor(conv.port);
  const model = conv.model || main?.model || null;
  const effort = conv.effort || cap?.last?.effort || null;
  // A live session knows whether its calls go through the capture proxy; a closed one does not say (null).
  const capturing: boolean | null = src.session ? !!src.session.coreFourCapture : null;
  const used: Record<string, number> = {};
  for (const e of conv.entries) for (const t of e.tools) used[t.name] = (used[t.name] || 0) + 1;
  return {
    'context.md': render.contextMd(conv.entries, { session: src.agentSession || src.capture, file: conv.file, cwd: src.cwd, tier: render.tierLine(stack, model, h.kind, o.tier || null, effort, conv.window), window: conv.window, full: o.full, prices: conv.prices }),
    'model.md': render.modelMd(stack, { model, tier: o.tier || null, effort, harness: h.kind }, o.reveal !== false),
    'system-prompt.md': render.systemPromptMd(main, { cwd: src.cwd, capturing }),
    'tools.md': render.toolsMd(main, { used, disabled: o.disabled, capturing }),
  };
}

module.exports = { files };
