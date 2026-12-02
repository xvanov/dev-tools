// Jarvis core four, opencode side (docs/native/CORE-FOUR.md; termhub/lib/coreFour/harness/opencode.ts).
//
// An opencode plugin termhub loads into every opencode session it starts, through
// OPENCODE_CONFIG_CONTENT={"plugin":["file://…/jarvis-core-four.js"]} plus JARVIS_CF_URL (the
// session's capture address in sessiond). opencode's HTTP API gives termhub the model, tokens, cost
// and tool list, but not the system prompt; this hook sees it, exactly as it goes to the model.
//
// Observe: a provider sessiond's capture proxy sees (JARVIS_PROXIED, comma-separated; `openrouter`, whose
// baseURL termhub points at /cf/<id>/openrouter/api/v1) is captured there, exactly as sent: nothing is sent
// from here for it. For any other provider (opencode's own free models), opencode runs
// `experimental.chat.system.transform` (the system prompt) and then `chat.params` (agent, model, reasoning
// options) for each model call; the pair is sent as one record to …/_record. Fire and forget: a capture must
// never slow or break the agent.
//
// Control: the session's *steer* — its core-four Change (GET …/_steer, set through POST
// /api/sessions/:id/core-four/control from the panel, or by Build at launch) — is applied with no restart
// (verified on opencode 1.18.15):
//   chat.message   each new user message: model, effort (opencode's variant), agent, appended system text, tools on/off
//   system.transform  every call of the main agent: `systemPrompt` replaces opencode's whole prompt
//                  (ia3-1's `--system-prompt`). Helper calls (title, compaction) keep theirs: the hook is
//                  not told the agent, so they are known by their fixed opening line (HELPER below, a
//                  copy of lib/coreFour/capture.ts HELPER_PROMPTS, which this file cannot load).
//   chat.params    every call: `maxTokens` caps the reply's output (ia3-1's per-tier maxTokens), so a
//                  spend-capped key is never reserved for a model's full output; and the main agent's calls
//                  get the effort variant's provider options (setting the message's variant alone is not
//                  enough: verified against a fake OpenRouter, the request carried no reasoning setting).
// Skills: `tool.execute.before` sends each `skill` tool call's skill name and call id to …/_record as
// {skill: {call, name}}, whatever the provider (no proxy keeps a call's input), so the Memory & skills view
// names the skills the agent loaded, not just how many.
// The TUI's own header still shows the model it thinks it is using; the core-four footer shows the one
// that answered.
//
// The `core_four` tool is not here: sessiond serves it to both harnesses over MCP (/cf/<id>/mcp,
// lib/coreFour/mcp.ts), and termhub adds that server to the session's config as `jarvis`.

const URL_ = process.env.JARVIS_CF_URL || '';
const PROXIED = new Set(String(process.env.JARVIS_PROXIED || '').split(',').map((x) => x.trim()).filter(Boolean));
const HELPER = /^(You are a title generator|You are an anchored context summarization assistant|Summarize )/;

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

  return {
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
    'tool.execute.before': async (input, output) => {
      if (!input || input.tool !== 'skill') return;
      const name = output && output.args && output.args.name;
      if (typeof name === 'string' && name.trim()) send({ harness: 'opencode', sessionID: input.sessionID || null, skill: { call: input.callID || null, name: name.trim() } });
    },
    'chat.params': async (input, output) => {
      const key = input.sessionID || '';
      const seen = pending.get(key);
      pending.delete(key);
      const s = await steer(2000);
      if (s && s.maxTokens && output) output.maxOutputTokens = Math.min(Number(output.maxOutputTokens) || Infinity, Number(s.maxTokens));
      // Effort: the message's `variant` set in chat.message is not read back for the request (opencode 1.18.15:
      // the call went out with no reasoning setting), so the variant's own provider options — opencode's,
      // per model (`input.model.variants`, e.g. OpenRouter {reasoning: {effort}}) — are applied here, to the
      // main agent's calls only (helpers such as title keep theirs).
      const effort = s && (s.effort || s.variant);
      const variants = input.model && input.model.variants;
      if (effort && output && output.options && variants && variants[effort] && !/^(title|summary|compaction)$/.test(String(input.agent || ''))) Object.assign(output.options, variants[effort]);
      const provider = (input.model && input.model.providerID) || null;
      if (provider && PROXIED.has(provider)) return; // the proxy records this call, exactly as sent
      const opts = (output && output.options) || {};
      send({
        harness: 'opencode',
        sessionID: input.sessionID || null,
        agent: input.agent || null,
        provider,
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
