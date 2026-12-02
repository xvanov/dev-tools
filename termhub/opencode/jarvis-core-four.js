// Jarvis core four, opencode side (docs/native/CORE-FOUR.md; termhub/lib/coreFourOpencode.ts).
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
// Control: `chat.message` runs on each new user message before anything is sent, and its message
// carries the model, agent, effort variant, extra system text and a tool on/off map. The plugin asks
// sessiond for this session's steer (GET …/_steer, set from the core-four panel) and applies it, so the
// model, prompt and tools change live, with no restart. Verified on opencode 1.18.15: model, agent,
// appended system text and the tool map all took effect. The TUI's own header still shows the model
// it thinks it is using; the core-four footer shows the one that answered.

const URL_ = process.env.JARVIS_CF_URL || '';

export const JarvisCoreFour = async () => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/cf\/[A-Za-z0-9_-]+$/.test(URL_)) return {};
  const pending = new Map(); // sessionID -> the system prompt seen for its next call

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

  const steer = async () => {
    try {
      const r = await fetch(`${URL_}/_steer`, { signal: AbortSignal.timeout(800) });
      return r.ok ? await r.json() : null;
    } catch { return null; }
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
      if (s.variant) m.variant = s.variant;
      if (s.agent) m.agent = s.agent;
      if (s.appendPrompt) m.system = m.system ? `${m.system}\n\n${s.appendPrompt}` : s.appendPrompt;
      if (s.tools && typeof s.tools === 'object') m.tools = { ...(m.tools || {}), ...s.tools };
    },
    'experimental.chat.system.transform': async (input, output) => {
      pending.set(input.sessionID || '', { system: Array.isArray(output.system) ? output.system.slice() : [], at: Date.now() });
    },
    'chat.params': async (input, output) => {
      const key = input.sessionID || '';
      const seen = pending.get(key);
      pending.delete(key);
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
        system: seen ? seen.system : null,
      });
    },
  };
};
