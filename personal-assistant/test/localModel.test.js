'use strict';

// The local coding model's status, start and stop (src/localModel.ts), its route and its panel text. No model,
// no PowerShell and no network: the HTTP read and the script run are injected.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../src/localModel.ts');
const { route } = require('../src/dashboard/localModel.ts');
const { localView } = require('../src/dashboard/build.board.client.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-localmodel-'));
const data = path.join(tmp, 'data');
const tool = path.join(tmp, 'repo', 'local-agent');
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(tool, { recursive: true });
fs.writeFileSync(path.join(tool, 'config.json'), JSON.stringify({ alias: 'm', port: 9 }));

(async () => {
  const calls = [];
  let up = false;
  const metrics = { live: { state: 'idle' }, engine: { context: 32768 }, requests: [{ decode_tok_s: 31.26 }, { decode_tok_s: null }], hardware: { gpu_mem_total: 8 * 1048576, gpu_mem_used: 3 * 1048576 } };
  const deps = {
    dataDir: data, repoRoot: path.join(tmp, 'repo'), platform: 'win32',
    get: async (url, key) => { calls.push([url, key]); return up ? (url.endsWith('/metrics') ? metrics : {}) : null; },
  };

  // Not installed: no key file, no script, or not Windows. Nothing is asked of the network.
  assert.strictEqual((await L.status(deps)).state, 'absent');
  await assert.rejects(L.control('start', deps), (e) => e.status === 409);
  assert.strictEqual(calls.length, 0);
  fs.writeFileSync(path.join(data, 'api-key'), 'k\n');
  fs.writeFileSync(path.join(tool, 'local-agent.ps1'), '');
  assert.strictEqual((await L.status({ ...deps, platform: 'linux' })).installed, false);

  // Stopped, then up: the key goes with /metrics only, and only to loopback.
  assert.strictEqual((await L.status(deps)).state, 'stopped');
  up = true;
  calls.length = 0;
  // PowerShell writes this file with a byte order mark.
  fs.writeFileSync(path.join(data, 'stopped.json'), '\uFEFF["task:pa-voice","ollama"]');
  const s = await L.status(deps);
  assert.deepStrictEqual([s.state, s.tokPerSec, s.context, s.gpuFreeMib, s.busy, s.paused], ['up', 31.3, 32768, 5, false, ['voice', 'Ollama']]);
  assert.deepStrictEqual(calls, [['http://127.0.0.1:9/health', null], ['http://127.0.0.1:9/metrics', 'k']]);

  // Start answers at once, a second press is refused while it runs, and a failure is kept for the page.
  up = false;
  let finish;
  const ran = [];
  const run = (script, verb) => { ran.push([path.basename(script), verb]); return new Promise((res, rej) => { finish = rej; }); };
  const r = await L.control('start', { ...deps, run });
  assert.strictEqual(r.state, 'starting');
  await assert.rejects(L.control('stop', { ...deps, run }), (e) => e.status === 409 && /already starting/.test(e.message));
  finish(new Error('the server stopped while loading'));
  await assert.rejects(r.done, /stopped while loading/);
  assert.deepStrictEqual(ran, [['local-agent.ps1', 'start']]);
  const after = await L.status(deps);
  assert.deepStrictEqual([after.state, after.error], ['stopped', 'the server stopped while loading']);
  const again = await L.control('stop', { ...deps, run: async () => {} });
  await again.done;
  assert.strictEqual((await L.status(deps)).error, null, 'a new action clears the old error');

  // The route: only the two verbs.
  assert.strictEqual(await route('POST', new URL('http://x/api/local-model/purge')), undefined);
  assert.strictEqual(await route('GET', new URL('http://x/api/local-model/start')), undefined, 'a GET starts nothing');

  // The panel.
  assert.deepStrictEqual([localView(s).verb, localView(after).verb, localView(r).verb], ['stop', 'start', null]);
  assert.ok(localView(s).lines.includes('Paused while it runs: voice, Ollama'));
  assert.ok(localView(after).lines.some((l) => /pauses voice/.test(l)), 'says what starting costs before you press');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('localModel ok');
})().catch((e) => { console.error(e); process.exit(1); });
