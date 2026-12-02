'use strict';

// Restart this machine from the browser — the remote power button.
//
//   GET  /api/machine/power
//     -> 200 {machine, platform, supported, graceful, force: {sysrqMask, sysrqAllowsReboot,
//             keyboards, rootTrigger}, last}
//   POST /api/machine/power  {action: 'restart'|'force-restart', confirm: <machine name>}
//     -> 202 {ok, action, machine}   (the work starts a moment later, after the answer is sent)
//
// Why it exists (2026-12-02): a kernel Oops in ext4's extent cache left the
// Ubuntu box half alive for three hours. sshd, sudo, docker, `systemctl reboot`
// all hung in uninterruptible kernel waits; termhub's shells were the one thing
// still answering, and nobody was home to hold the power button. What got it
// back was typing Alt+SysRq+S/U/B *as keystrokes*: the termhub user is in the
// `input` group, so it may write events to the laptop keyboard's evdev node,
// and the kernel's sysrq handler acts on them exactly as on real keys — no
// root, no sudo, no systemd, no filesystem write. This module makes that a
// button, behind a gentler first try.
//
// The ladder (Linux):
//   restart        1. `systemctl --no-ask-password reboot`, then `sudo -n systemctl reboot`,
//                     each bounded (GRACEFUL_TIMEOUT_MS). A call that hangs is the hung-box
//                     case, so it escalates to force rather than waiting on it.
//                  2. Still alive FORCE_AFTER_MS after systemd accepted it: force.
//   force-restart  1. /proc/sysrq-trigger directly (only works as root).
//                  2. Alt+SysRq+S, U, B typed into every keyboard whose handlers include
//                     `sysrq`, when kernel.sysrq lets the keyboard reboot (bit 128, or 1).
//                  3. Still alive after VERIFY_MS: `sudo -n` writes the trigger (it may
//                     hang — sudo enumerates network interfaces, which a stuck rtnl
//                     lock blocks; that's why it is last).
// Windows: `shutdown /r /t 5`, force `shutdown /r /f /t 0`. Elsewhere: 501.
//
// S (sync) and U (remount read-only) go before B so a forced restart loses as
// little as it can; each is a no-op if the kernel mask doesn't allow it.
//
// Guarded like every state-changing route (lib/requestGuard.ts: X-Termhub,
// JSON, same host), plus `confirm` must name this machine, so a mistyped call
// meant for another tab's machine can't reboot this one. It adds no capability:
// a termhub shell could type the same keys (AGENT.md, *Security notes*).
//
// Served by the FRONT: it is the tier most likely to still answer, and needs
// nothing sessiond holds.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { checkProgrammaticRequest } = require('./requestGuard.ts');

const GRACEFUL_TIMEOUT_MS = 20_000;
const FORCE_AFTER_MS = 120_000;
const VERIFY_MS = 15_000;
const START_DELAY_MS = 500;
const MAX_BODY_BYTES = 4096;

// Linux input-event codes (include/uapi/linux/input-event-codes.h).
const EV_SYN = 0;
const EV_KEY = 1;
const KEY_LEFTALT = 56;
const KEY_SYSRQ = 99;
const SYSRQ_KEYS: Record<string, number> = { s: 31, u: 22, b: 48 };
// kernel.sysrq bits (Documentation/admin-guide/sysrq.rst); 1 means everything.
const SYSRQ_BITS: Record<string, number> = { s: 16, u: 32, b: 128 };

/** Pure: does a kernel.sysrq value let the keyboard send `key`? */
function sysrqAllows(mask: number | null, key: string) {
  if (mask == null || !Number.isFinite(mask)) return false;
  if (mask === 1) return true;
  return (mask & (SYSRQ_BITS[key] ?? 0)) !== 0;
}

/** Pure: /proc/bus/input/devices → [{name, event}] for keyboards the sysrq handler listens to. */
function parseSysrqKeyboards(text: string) {
  const out: { name: string; event: string }[] = [];
  for (const block of String(text || '').split(/\n\s*\n/)) {
    const name = (block.match(/^N: Name="(.*)"$/m) || [])[1] || '';
    const handlers = ((block.match(/^H: Handlers=(.*)$/m) || [])[1] || '').trim().split(/\s+/);
    const event = handlers.find((h) => /^event\d+$/.test(h));
    if (event && handlers.includes('sysrq') && handlers.includes('kbd')) out.push({ name, event: `/dev/input/${event}` });
  }
  return out;
}

/** Pure: the input_event records for one Alt+SysRq+<key> press and release (64-bit layout). */
function sysrqChord(key: string) {
  const code = SYSRQ_KEYS[key];
  if (code == null) throw new Error(`no sysrq key ${key}`);
  const seq: [number, number][] = [[KEY_LEFTALT, 1], [KEY_SYSRQ, 1], [code, 1], [code, 0], [KEY_SYSRQ, 0], [KEY_LEFTALT, 0]];
  const buf = Buffer.alloc(seq.length * 2 * 24);
  let o = 0;
  const put = (type: number, c: number, v: number) => {
    // struct input_event: timeval (2 × 64-bit, zero = "now"), u16 type, u16 code, s32 value
    buf.writeBigInt64LE(0n, o); buf.writeBigInt64LE(0n, o + 8);
    buf.writeUInt16LE(type, o + 16); buf.writeUInt16LE(c, o + 18); buf.writeInt32LE(v, o + 20);
    o += 24;
  };
  for (const [c, v] of seq) { put(EV_KEY, c, v); put(EV_SYN, 0, 0); }
  return buf;
}

/** Pure: the request body → {action} or {error}. */
function parseRequest(body: any, machine: string) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be a JSON object' };
  if (body.action !== 'restart' && body.action !== 'force-restart') return { error: "action must be 'restart' or 'force-restart'" };
  if (typeof body.confirm !== 'string' || body.confirm.trim().toLowerCase() !== String(machine).toLowerCase()) {
    return { error: `confirm must name this machine (${machine})` };
  }
  return { action: body.action };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run argv, resolve {code, timedOut, error?} within timeoutMs; never rejects. A hung child is left behind, not waited on. */
function runBounded(argv: string[], timeoutMs: number) {
  return new Promise<any>((resolve) => {
    let child: any;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true });
    } catch (e: any) { return resolve({ code: null, timedOut: false, error: String(e.message || e) }); }
    child.unref();
    const timer = setTimeout(() => resolve({ code: null, timedOut: true }), timeoutMs);
    child.on('error', (e: any) => { clearTimeout(timer); resolve({ code: null, timedOut: false, error: `${e.code || 'error'}: ${e.message}` }); });
    child.on('exit', (code: any) => { clearTimeout(timer); resolve({ code, timedOut: false }); });
  });
}

/** The real machine: every effect behind one object, so tests swap it whole. */
function realSystem() {
  return {
    platform: process.platform,
    readFile: (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
    canWrite: (p: string) => { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } },
    async writeKeys(device: string, keys: string[], gapMs: number) {
      const fh = await fs.promises.open(device, fs.constants.O_WRONLY);
      try {
        let first = true;
        for (const key of keys) {
          if (!first) await sleep(gapMs);
          first = false;
          await fh.write(sysrqChord(key));
        }
      } finally { await fh.close(); }
    },
    async writeTrigger(keys: string[], gapMs: number) {
      for (let i = 0; i < keys.length; i++) {
        if (i) await sleep(gapMs);
        await fs.promises.writeFile('/proc/sysrq-trigger', keys[i]);
      }
    },
    run: runBounded,
    sleep,
  };
}

function createMachinePower({ system = realSystem(), log = (m: string) => console.log(`[power] ${m}`),
  gracefulTimeoutMs = GRACEFUL_TIMEOUT_MS, forceAfterMs = FORCE_AFTER_MS, verifyMs = VERIFY_MS }:
  { system?: any; log?: (m: string) => void; gracefulTimeoutMs?: number; forceAfterMs?: number; verifyMs?: number } = {}) {
  let last: any = null;
  let busy = false;

  function sysrqMask() {
    const raw = system.readFile('/proc/sys/kernel/sysrq');
    const n = raw == null ? NaN : parseInt(String(raw).trim(), 10);
    return Number.isFinite(n) ? n : null;
  }
  function keyboards() {
    return parseSysrqKeyboards(system.readFile('/proc/bus/input/devices') || '')
      .map((k) => ({ ...k, writable: system.canWrite(k.event) }));
  }

  function status() {
    const platform = system.platform;
    if (platform === 'win32') return { platform, supported: true, graceful: true, force: { via: 'shutdown /f' }, last };
    if (platform !== 'linux') return { platform, supported: false, graceful: false, force: null, last };
    const mask = sysrqMask();
    return {
      platform, supported: true, graceful: true,
      force: {
        sysrqMask: mask,
        sysrqAllowsReboot: sysrqAllows(mask, 'b'),
        keyboards: keyboards(),
        rootTrigger: system.canWrite('/proc/sysrq-trigger'),
      },
      last,
    };
  }

  function step(name: string, ok: boolean, detail: string = '') {
    last.steps.push({ step: name, ok, detail, at: new Date().toISOString() });
    log(`${name}: ${ok ? 'ok' : 'failed'}${detail ? ` (${detail})` : ''}`);
  }

  async function forceLinux() {
    const mask = sysrqMask();
    const keys = ['s', 'u', 'b'].filter((k) => k === 'b' || sysrqAllows(mask, k));
    if (system.canWrite('/proc/sysrq-trigger')) {
      try { await system.writeTrigger(['s', 'u', 'b'], 1500); step('sysrq-trigger', true); } catch (e: any) { step('sysrq-trigger', false, String(e.message || e)); }
      await system.sleep(verifyMs);
    }
    if (sysrqAllows(mask, 'b')) {
      const kbds = keyboards().filter((k) => k.writable);
      if (!kbds.length) step('sysrq-keys', false, 'no writable keyboard with the sysrq handler (is the user in the input group?)');
      for (const k of kbds) {
        try { await system.writeKeys(k.event, keys, 1500); step('sysrq-keys', true, `${k.event} ${k.name}`); break; } catch (e: any) { step('sysrq-keys', false, `${k.event}: ${e.message || e}`); }
      }
      await system.sleep(verifyMs);
    } else {
      step('sysrq-keys', false, `kernel.sysrq=${mask} does not let the keyboard reboot (needs 1 or bit 128)`);
    }
    // Last: sudo may itself be what hangs. Fire and don't wait on it.
    const r = await system.run(['sudo', '-n', 'sh', '-c',
      'echo s > /proc/sysrq-trigger; sleep 2; echo u > /proc/sysrq-trigger; sleep 1; echo b > /proc/sysrq-trigger'], verifyMs);
    step('sudo-sysrq', !r.timedOut && r.code === 0, r.timedOut ? 'sudo did not return' : (r.error || `exit ${r.code}`));
    await system.sleep(verifyMs);
    step('still-running', false, 'every force path was tried; the machine is still up');
  }

  async function gracefulLinux() {
    for (const argv of [['systemctl', '--no-ask-password', 'reboot'], ['sudo', '-n', 'systemctl', 'reboot']]) {
      const r = await system.run(argv, gracefulTimeoutMs);
      const ok = !r.timedOut && r.code === 0;
      step(argv.join(' '), ok, r.timedOut ? `no answer in ${gracefulTimeoutMs} ms` : (r.error || `exit ${r.code}`));
      if (ok) {
        // systemd took it. If we're still here long after, the shutdown is stuck.
        await system.sleep(forceAfterMs);
        step('graceful-stalled', false, `still up ${forceAfterMs} ms after systemd accepted the reboot`);
        return false;
      }
      if (r.timedOut) return false; // a hung systemctl is the hung-box case: escalate now
    }
    return false;
  }

  async function execute(action: string) {
    if (system.platform === 'win32') {
      const argv = action === 'force-restart' ? ['shutdown', '/r', '/f', '/t', '0'] : ['shutdown', '/r', '/t', '5'];
      const r = await system.run(argv, gracefulTimeoutMs);
      step(argv.join(' '), !r.timedOut && r.code === 0, r.timedOut ? 'no answer' : (r.error || `exit ${r.code}`));
      return;
    }
    if (action === 'restart') await gracefulLinux();
    await forceLinux();
  }

  /** Start a restart; resolves when the ladder ends (normally never: the machine goes down). */
  function start(action: string) {
    if (busy) return null;
    busy = true;
    last = { action, startedAt: new Date().toISOString(), steps: [] };
    log(`${action} requested`);
    const done = (async () => {
      await system.sleep(START_DELAY_MS); // let the 202 reach the browser first
      await execute(action);
    })().catch((e: any) => step('error', false, String(e.message || e))).finally(() => { busy = false; });
    return done;
  }

  return { status, start, get busy() { return busy; } };
}

function readBody(req: any) {
  return new Promise<any>((resolve) => {
    const chunks: any[] = [];
    let total = 0;
    req.on('data', (c: any) => { total += c.length; if (total <= MAX_BODY_BYTES) chunks.push(c); });
    req.on('end', () => {
      if (total > MAX_BODY_BYTES) return resolve({ error: 'body too large', status: 413 });
      try { const raw = Buffer.concat(chunks).toString('utf8'); resolve({ body: raw ? JSON.parse(raw) : {} }); } catch { resolve({ error: 'body is not valid JSON', status: 400 }); }
    });
    req.on('error', () => resolve({ error: 'request failed', status: 400 }));
  });
}

let shared: any = null;

/** The route, for the front. Returns true when it answered. `power`, `machine` and `env` are for tests. */
function handle(req: any, res: any, url: any, { sendJson, power, machine = process.env.TERMHUB_MACHINE || os.hostname(), env }:
  { sendJson?: any; power?: any; machine?: string; env?: Record<string, string | undefined> | null } = {}) {
  if (url.pathname !== '/api/machine/power') return false;
  const p = power || (shared ||= createMachinePower());
  if (req.method === 'GET') { sendJson(res, 200, { machine, ...p.status() }); return true; }
  if (req.method !== 'POST') { res.setHeader('Allow', 'GET, POST'); sendJson(res, 405, { error: 'GET or POST' }); req.resume(); return true; }
  const refused = checkProgrammaticRequest(req, { env });
  if (refused) { sendJson(res, refused.status, { error: refused.error }); req.resume(); return true; }
  (async () => {
    const read = await readBody(req);
    if (read.error) return sendJson(res, read.status, { error: read.error });
    const parsed = parseRequest(read.body, machine);
    if (parsed.error) return sendJson(res, 400, { error: parsed.error });
    const st = p.status();
    if (!st.supported) return sendJson(res, 501, { error: `restarting is not supported on ${st.platform}` });
    if (!p.start(parsed.action)) return sendJson(res, 409, { error: 'a restart is already under way', last: st.last });
    return sendJson(res, 202, { ok: true, action: parsed.action, machine });
  })().catch((e: any) => sendJson(res, 500, { error: String(e.message || e) }));
  return true;
}

module.exports = {
  handle, createMachinePower, parseSysrqKeyboards, sysrqAllows, sysrqChord, parseRequest,
  GRACEFUL_TIMEOUT_MS, FORCE_AFTER_MS, VERIFY_MS,
};
