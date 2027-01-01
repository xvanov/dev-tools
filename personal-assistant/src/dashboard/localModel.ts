'use strict';

// The Build page's Local model panel. The work is in src/localModel.ts, which `pa local-model` uses too.
//
//   GET  /api/local-model          { installed, state: absent|stopped|starting|up|stopping, model, url, busy, tokPerSec,
//                                    context, gpuFreeMib, paused: [what it turned off], error }
//   POST /api/local-model/start    the same body at once; the page polls until it is up
//   POST /api/local-model/stop
//
// Mounted through server.ts jsonModule: X-PA on every POST, a thrown error's status is the reply's.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

async function route(method: string | undefined, url: URL) {
  const L = require('../localModel.ts');
  if (method === 'GET' && url.pathname === '/api/local-model') return L.status();
  if (method === 'POST') {
    const m = /^\/api\/local-model\/(start|stop)$/.exec(url.pathname);
    if (!m) return undefined;
    const { done: _done, ...now } = await L.control(m[1]);
    return now;
  }
  return undefined;
}

module.exports = { route };
