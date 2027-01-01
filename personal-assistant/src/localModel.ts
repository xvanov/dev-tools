'use strict';

// The local coding model (dev-tools/local-agent): whether it runs on this machine, and its start and stop. The Build
// page's panel (dashboard/localModel.ts) and `pa local-model` both come here.
//
// Status is read without starting a process (the page asks every few seconds): the server's own /health and /metrics,
// and the list local-agent.ps1 keeps of what it paused. Start and stop run local-agent.ps1, which owns the rules:
// what shares the graphics card is paused first, and only what was paused is started again. Nothing here sends a
// prompt, and the key only ever goes to 127.0.0.1.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Row = import('./repo/types.ts').Row;
type Verb = 'start' | 'stop';
type Deps = {
  dataDir?: string; repoRoot?: string; platform?: string;
  get?: (url: string, key: string | null) => Promise<Row | null>;
  run?: (script: string, verb: Verb) => Promise<void>;
};

const fs = require('fs');
const path = require('path');

const NAMES: Record<string, string> = {
  'task:pa-voice': 'voice', 'task:pa-capture-mic': 'microphone capture', 'task:pa-capture-loopback': 'meeting audio capture',
  dictation: 'dictation', ollama: 'Ollama',
};

/** The start or stop under way in this process, and how the last one failed. */
let pending: { verb: Verb; done: Promise<void> } | null = null;
let lastError: string | null = null;

const readText = (f: string): string | null => { try { return fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };
function readJson(f: string) { try { return JSON.parse(readText(f) || 'null'); } catch { return null; } }

function places({ dataDir, repoRoot }: Deps) {
  const data = dataDir || process.env.LOCAL_AGENT_DATA || path.join(process.env.LOCALAPPDATA || '', 'local-agent');
  const tool = path.join(repoRoot || require('./config.ts').config.repoRoot, 'local-agent');
  return { data, script: path.join(tool, 'local-agent.ps1'), config: { ...readJson(path.join(tool, 'config.json')), ...readJson(path.join(data, 'config.json')) } as Row };
}

async function httpGet(url: string, key: string | null): Promise<Row | null> {
  try {
    const r = await fetch(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(1500) });
    return r.ok ? ((await r.json().catch(() => ({}))) as Row) : null;
  } catch { return null; }
}

function runScript(script: string, verb: Verb): Promise<void> {
  return new Promise((resolve, reject) => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, verb],
      { windowsHide: true, timeout: 6 * 60_000 }, (err: Error | null, out: string, stderr: string) => {
        if (!err) return resolve();
        // PowerShell puts the thrown text first, then where it was thrown.
        const line = String(stderr || out || err.message).split(/\r?\n/).map((l) => l.trim()).find(Boolean) || err.message;
        reject(new Error(line.slice(0, 300)));
      });
  });
}

/** Pure. What the page shows of the server's /metrics. */
function metricsView(m: Row | null) {
  const { live, engine, hardware, requests }: any = m || {};
  const last = Array.isArray(requests) ? [...requests].reverse().find((r: Row) => r && r.decode_tok_s) : null;
  return {
    busy: Boolean(live?.state && live.state !== 'idle'),
    tokPerSec: last ? Math.round(last.decode_tok_s * 10) / 10 : null,
    context: engine?.context || null,
    gpuFreeMib: hardware?.gpu_mem_total ? Math.round((hardware.gpu_mem_total - hardware.gpu_mem_used) / 1048576) : null,
  };
}

async function status(deps: Deps = {}) {
  const { data, script, config } = places(deps);
  const keyFile = path.join(data, 'api-key');
  const installed = (deps.platform || process.platform) === 'win32' && fs.existsSync(script) && fs.existsSync(keyFile);
  if (!installed) return { installed: false, state: 'absent', model: null, url: null, paused: [], error: null, ...metricsView(null) };
  const url = `http://127.0.0.1:${Number(config.port) || 8088}`;
  const get = deps.get || httpGet;
  const up = Boolean(await get(`${url}/health`, null));
  const metrics = up ? await get(`${url}/metrics`, (readText(keyFile) || '').trim()) : null;
  const paused = [readJson(path.join(data, 'stopped.json')) || []].flat().map((x: unknown) => NAMES[String(x)] || String(x));
  const state = pending ? (pending.verb === 'start' ? 'starting' : 'stopping') : up ? 'up' : 'stopped';
  return { installed: true, state, model: String(config.alias || ''), url, paused, error: lastError, ...metricsView(metrics) };
}

/** Start or stop. Resolves as soon as it is under way (a start takes about a minute); `done` settles with it. */
async function control(verb: Verb, deps: Deps = {}) {
  const now = await status(deps);
  const refuse = (status: number, text: string) => { throw Object.assign(new Error(text), { status }); };
  if (!now.installed) refuse(409, 'the local model is not installed on this machine (local-agent/README.md)');
  if (pending) refuse(409, `already ${now.state}`);
  lastError = null;
  const done = (deps.run || runScript)(places(deps).script, verb)
    .catch((e: Error) => { lastError = e.message; throw e; })
    .finally(() => { pending = null; });
  done.catch(() => { /* kept in lastError */ });
  pending = { verb, done };
  return { ...(await status(deps)), done };
}

module.exports = { status, control, metricsView };
