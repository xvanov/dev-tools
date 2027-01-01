'use strict';

// `pa local-model`: the local coding model (src/localModel.ts), as on the Build page's panel.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

const HELP = `pa local-model — the coding model that runs on this machine (local-agent/README.md)

  pa local-model status           is it up, how fast was the last reply, what it paused
  pa local-model start            load it (about a minute). Voice, audio capture, dictation and Ollama are
                                  paused first: they share the graphics card
  pa local-model stop             unload it and start again what was paused
`;

function make(out: any, fail: any) {
  return {
    async 'local-model'(args: any) {
      const L = require('../localModel.ts');
      const sub = args[0] || 'status';
      if (sub === 'help') return out(HELP);
      if (sub === 'start' || sub === 'stop') {
        const r = await L.control(sub);
        out(sub === 'start' ? 'loading, about a minute…' : 'stopping…');
        await r.done;
      } else if (sub !== 'status') return fail(`unknown local-model command "${sub}"\n${HELP}`);
      const s = await L.status();
      if (!s.installed) return out('not installed on this machine (local-agent/README.md)');
      out(`${s.model}: ${s.state}${s.state === 'up' ? ` at ${s.url}${s.busy ? ', busy' : ''}${s.tokPerSec ? `, last reply ${s.tokPerSec} tok/s` : ''}` : ''}`);
      if (s.paused.length) out(`paused while it runs: ${s.paused.join(', ')}`);
      if (s.error) out(`last error: ${s.error}`);
    },
  };
}

module.exports = { make, HELP };
