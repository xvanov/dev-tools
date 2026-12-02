// Jarvis core four, opencode side (docs/native/CORE-FOUR.md; termhub/lib/coreFour/harness/opencode.ts).
//
// An opencode plugin termhub loads into every opencode session it starts, through
// OPENCODE_CONFIG_CONTENT={"plugin":["file://…/jarvis-core-four.js"]} plus JARVIS_CF_URL (the
// session's capture address in sessiond). opencode's HTTP API gives termhub the model, tokens, cost
// and tool list, but not the system prompt; this hook sees it, exactly as it goes to the model.
//
// Observe: for each model call opencode runs `experimental.chat.system.transform` (the system prompt)
// and then `chat.params` (agent, model, reasoning options); the pair is sent as one record. Fire and
// forget: a capture must never slow or break the agent.
//
// Control: the session's *steer* — its core-four Change (GET …/_steer, set through POST
// /api/sessions/:id/core-four/control from the panel, or by Build at launch) — is applied with no restart
// (verified on opencode 1.18.15):
//   chat.message   each new user message: model, effort (opencode's variant), agent, appended system text, tools on/off
//   system.transform  every call of the main agent: `systemPrompt` replaces opencode's whole prompt
//                  (ia3-1's `--system-prompt`). Helper calls (title, compaction) keep theirs: the hook is
//                  not told the agent, so they are known by their fixed opening line (HELPER below;
//                  sessiond knows the same calls by agent name, lib/coreFour/capture.ts HELPER).
//   chat.params    every call: `maxTokens` caps the reply's output (ia3-1's per-tier maxTokens), so a
//                  spend-capped key is never reserved for a model's full output.
// The TUI's own header still shows the model it thinks it is using; the core-four footer shows the one
// that answered.
//
// Tool: `core_four({output_dir?})` (ia3-1's tool of the same name): the agent writes its own four,
// context.md, model.md, system-prompt.md and tools.md, rendered by sessiond (…/_dump), into a folder
// (default tmp/core-four, relative to the session's directory). Its argument schema needs zod, which
// opencode installs with @opencode-ai/plugin in its config folder; without it the tool takes no argument.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const URL_ = process.env.JARVIS_CF_URL || '';
const HELPER = /^(You are a title generator|You are an anchored context summarization assistant|Summarize )/;

let z = null;
for (const base of [process.env.OPENCODE_CONFIG_DIR, path.join(os.homedir(), '.config', 'opencode')]) {
  if (!base || z) continue;
  try { z = createRequire(path.join(base, 'package.json'))('zod'); } catch { /* try the next */ }
}

export const JarvisCoreFour = async () => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/cf\/[A-Za-z0-9_-]+$/.test(URL_)) return {};
  const pending = new Map(); // sessionID -> {system as sent, mode} for its next call
  let cached = { at: 0, steer: null };

  const send = (rec) => {
    try {
      fetch(`${URL_}/_record`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(rec),
        signal: AbortSignal.timeout(3000),
      }).catch(() => {});
    } catch { /* never break the agent */ }
  };

  const steer = async (maxAgeMs = 0) => {
    if (maxAgeMs && Date.now() - cached.at < maxAgeMs) return cached.steer;
    try {
      const r = await fetch(`${URL_}/_steer`, { signal: AbortSignal.timeout(800) });
      cached = { at: Date.now(), steer: r.ok ? await r.json() : null };
    } catch { cached = { at: Date.now(), steer: null }; }
    return cached.steer;
  };

  const coreFour = {
    description: 'Write your own core four (context, model, system prompt, tools) to disk as context.md, model.md, system-prompt.md and tools.md. Returns the absolute paths of the four files.',
    args: z ? { output_dir: z.string().optional().describe('Folder to write into: relative to the session directory, absolute, or ~/…. Default tmp/core-four.') } : {},
    async execute(args, ctx) {
      const raw = (args && args.output_dir) || 'tmp/core-four';
      const base = (ctx && ctx.directory) || process.cwd();
      const dir = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(base, raw);
      const r = await fetch(`${URL_}/_dump?session=${encodeURIComponent((ctx && ctx.sessionID) || '')}`, { signal: AbortSignal.timeout(20000) });
      if (!r.ok) return `core_four failed: sessiond answered ${r.status}`;
      const files = (await r.json()).files || {};
      fs.mkdirSync(dir, { recursive: true });
      const out = [];
      for (const name of ['context.md', 'model.md', 'system-prompt.md', 'tools.md']) {
        if (typeof files[name] !== 'string') continue;
        const f = path.join(dir, name);
        fs.writeFileSync(f, files[name]);
        out.push(f);
      }
      return out.join('\n');
    },
  };

  return {
    tool: { core_four: coreFour },
    'chat.message': async (_input, output) => {
      const s = await steer();
      const m = output && output.message;
      if (!s || !m) return;
      if (s.model && s.model.includes('/')) {
        const i = s.model.indexOf('/');
        m.model = { providerID: s.model.slice(0, i), modelID: s.model.slice(i + 1) };
      }
      const effort = s.effort || s.variant; // `variant`: what a sessiond before D37 sent
      if (effort) m.variant = effort;
      if (s.agent) m.agent = s.agent;
      if (s.appendPrompt && !s.systemPrompt) m.system = m.system ? `${m.system}\n\n${s.appendPrompt}` : s.appendPrompt;
      if (s.tools && typeof s.tools === 'object') m.tools = { ...(m.tools || {}), ...s.tools };
    },
    'experimental.chat.system.transform': async (input, output) => {
      const sys = Array.isArray(output.system) ? output.system : [];
      const helper = HELPER.test(String(sys[0] || ''));
      let mode = 'default';
      if (!helper) {
        const s = await steer(2000);
        if (s && s.systemPrompt) {
          sys.splice(0, sys.length, s.appendPrompt ? `${s.systemPrompt}\n\n${s.appendPrompt}` : s.systemPrompt);
          mode = 'override';
        } else if (s && s.appendPrompt) mode = 'append';
      }
      pending.set(input.sessionID || '', { system: sys.slice(), mode, at: Date.now() });
    },
    'chat.params': async (input, output) => {
      const key = input.sessionID || '';
      const seen = pending.get(key);
      pending.delete(key);
      const s = await steer(2000);
      if (s && s.maxTokens && output) output.maxOutputTokens = Math.min(Number(output.maxOutputTokens) || Infinity, Number(s.maxTokens));
      const opts = (output && output.options) || {};
      send({
        harness: 'opencode',
        sessionID: input.sessionID || null,
        agent: input.agent || null,
        provider: (input.model && input.model.providerID) || null,
        model: (input.model && input.model.id) || null,
        variant: (input.message && input.message.variant) || null,
        disabled_tools: input.message && input.message.tools ? Object.keys(input.message.tools).filter((k) => input.message.tools[k] === false) : [],
        effort: opts.reasoningEffort || (opts.thinking && opts.thinking.type) || null,
        max_tokens: (output && output.maxOutputTokens) || null,
        prompt_mode: seen ? seen.mode : null,
        system: seen ? seen.system : null,
      });
    },
  };
};
