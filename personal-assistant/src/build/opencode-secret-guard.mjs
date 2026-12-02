// The secrets guard (PLAN.md D41), opencode side: an opencode plugin a Build run's config names
// (src/build/harness.ts opencodeConfig) when its profile keeps the guard on. Before each tool call it asks
// secretGuard.ts checkTool, the same rules Claude Code's PreToolUse hook uses; a refusal throws, and opencode
// gives the agent the message instead of the result. opencode's own `permission.read` patterns (the same
// config) are the first layer for its read tool; this adds bash, grep and the paths patterns cannot express.
//
// Active only with JARVIS_SECRET_GUARD=1 (Build sets it for the run's session), so a Run session that happens to
// load this config is untouched. A guard error never stops the agent. Not a sandbox: see secretGuard.ts.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const JarvisSecretGuard = async () => {
  if (process.env.JARVIS_SECRET_GUARD !== '1') return {};
  let G = null;
  try { G = require('./secretGuard.ts'); } catch { return {}; }
  return {
    'tool.execute.before': async (input, output) => {
      let v = null;
      try { v = G.checkTool(input && input.tool, (output && output.args) || {}, { cwd: process.cwd(), findSecret: G.findSecretFile }); } catch { v = null; }
      if (v) throw new Error(v.reason);
    },
  };
};
