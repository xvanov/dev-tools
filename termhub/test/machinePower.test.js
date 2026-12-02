'use strict';

// lib/machinePower.ts — the remote power button.
//
// What earns a test: the sysrq keystrokes are encoded exactly as the kernel's
// struct input_event wants them; only keyboards the sysrq handler listens to
// are chosen; the kernel.sysrq mask is honoured; the ladder escalates from
// systemd to force when systemctl hangs (the 2026-12-02 incident); and the
// route refuses a POST without the guard headers or naming another machine.
// Every effect goes through a fake system: nothing here can reboot anything.

const assert = require('assert');
const { EventEmitter } = require('events');
const {
  handle, createMachinePower, parseSysrqKeyboards, sysrqAllows, sysrqChord, parseRequest,
} = require('../lib/machinePower.ts');

// ---- pure parts -------------------------------------------------------------

const DEVICES = `I: Bus=0011 Vendor=0001 Product=0001 Version=ab83
N: Name="AT Translated Set 2 keyboard"
P: Phys=isa0060/serio0/input0
H: Handlers=sysrq kbd event4 leds
B: EV=120013

I: Bus=0019 Vendor=0000 Product=0001 Version=0000
N: Name="Power Button"
H: Handlers=kbd event2
B: EV=3

I: Bus=0003 Vendor=046d Product=c52b Version=0111
N: Name="Logitech USB Receiver Mouse"
H: Handlers=mouse0 event7
B: EV=17
`;
assert.deepStrictEqual(parseSysrqKeyboards(DEVICES), [{ name: 'AT Translated Set 2 keyboard', event: '/dev/input/event4' }]);
assert.deepStrictEqual(parseSysrqKeyboards(''), []);

// Ubuntu's default 176 = sync(16) + remount(32) + reboot(128).
assert.ok(sysrqAllows(176, 's') && sysrqAllows(176, 'u') && sysrqAllows(176, 'b'));
assert.ok(sysrqAllows(1, 'b'));
assert.ok(!sysrqAllows(0, 'b'));
assert.ok(!sysrqAllows(16, 'b'));
assert.ok(!sysrqAllows(null, 'b'));

// Alt down, SysRq down, B down, B up, SysRq up, Alt up — each followed by SYN.
const chord = sysrqChord('b');
assert.strictEqual(chord.length, 12 * 24);
const events = [];
for (let o = 0; o < chord.length; o += 24) {
  assert.strictEqual(chord.readBigInt64LE(o), 0n);
  events.push([chord.readUInt16LE(o + 16), chord.readUInt16LE(o + 18), chord.readInt32LE(o + 20)]);
}
assert.deepStrictEqual(events.filter((e) => e[0] === 1), [[1, 56, 1], [1, 99, 1], [1, 48, 1], [1, 48, 0], [1, 99, 0], [1, 56, 0]]);
assert.deepStrictEqual(events.filter((e, i) => i % 2 === 1), Array(6).fill([0, 0, 0]));
assert.throws(() => sysrqChord('x'));

assert.deepStrictEqual(parseRequest({ action: 'restart', confirm: 'K-911-X17' }, 'k-911-X17'), { action: 'restart' });
assert.ok(parseRequest({ action: 'restart', confirm: 'other-box' }, 'k-911-X17').error);
assert.ok(parseRequest({ action: 'shutdown', confirm: 'k-911-X17' }, 'k-911-X17').error);
assert.ok(parseRequest([], 'k').error);

// ---- the ladder, against a fake machine -------------------------------------

function fakeSystem({ platform = 'linux', mask = '176', run = () => ({ code: 0, timedOut: false }), writable = ['/dev/input/event4'] } = {}) {
  const calls = [];
  return {
    calls,
    platform,
    readFile: (p) => (p === '/proc/sys/kernel/sysrq' ? mask : p === '/proc/bus/input/devices' ? DEVICES : null),
    canWrite: (p) => writable.includes(p),
    async writeKeys(device, keys) { calls.push(['keys', device, keys.join('')]); },
    async writeTrigger(keys) { calls.push(['trigger', keys.join('')]); },
    async run(argv) { calls.push(['run', argv.join(' ')]); return run(argv); },
    async sleep() {},
  };
}
const quiet = () => {};

(async () => {
  // Force: keys first (no root), then sudo as the last resort.
  {
    const sys = fakeSystem();
    const p = createMachinePower({ system: sys, log: quiet });
    await p.start('force-restart');
    assert.deepStrictEqual(sys.calls[0], ['keys', '/dev/input/event4', 'sub']);
    assert.ok(sys.calls[1][1].startsWith('sudo -n sh -c'));
    assert.ok(!sys.calls.some((c) => c[1] && String(c[1]).startsWith('systemctl')), 'force never asks systemd');
    assert.strictEqual(p.status().last.steps.at(-1).step, 'still-running');
  }

  // Restart: systemctl hangs (the incident) -> no sudo systemctl wait, straight to keys.
  {
    const sys = fakeSystem({ run: (argv) => (argv[0] === 'systemctl' ? { code: null, timedOut: true } : { code: 0, timedOut: false }) });
    const p = createMachinePower({ system: sys, log: quiet });
    await p.start('restart');
    assert.strictEqual(sys.calls[0][1], 'systemctl --no-ask-password reboot');
    assert.deepStrictEqual(sys.calls[1], ['keys', '/dev/input/event4', 'sub']);
  }

  // Restart: systemctl refused (exit 1) -> sudo -n systemctl; accepted -> force only after the stall wait.
  {
    const sys = fakeSystem({ run: (argv) => (argv[0] === 'systemctl' ? { code: 1, timedOut: false } : { code: 0, timedOut: false }) });
    const p = createMachinePower({ system: sys, log: quiet });
    await p.start('restart');
    assert.strictEqual(sys.calls[1][1], 'sudo -n systemctl reboot');
    const steps = p.status().last.steps.map((s) => s.step);
    assert.ok(steps.indexOf('graceful-stalled') < steps.indexOf('sysrq-keys'));
  }

  // A mask that forbids keyboard reboot: no keys typed, sudo still tried.
  {
    const sys = fakeSystem({ mask: '0' });
    const p = createMachinePower({ system: sys, log: quiet });
    await p.start('force-restart');
    assert.ok(!sys.calls.some((c) => c[0] === 'keys'));
    assert.ok(sys.calls.some((c) => c[0] === 'run'));
    assert.strictEqual(p.status().force.sysrqAllowsReboot, false);
  }

  // Mask 48 lacks reboot; mask 128 lacks sync/remount: only 'b' is typed.
  {
    const sys = fakeSystem({ mask: '128' });
    await createMachinePower({ system: sys, log: quiet }).start('force-restart');
    assert.deepStrictEqual(sys.calls[0], ['keys', '/dev/input/event4', 'b']);
  }

  // Root: the trigger file first.
  {
    const sys = fakeSystem({ writable: ['/dev/input/event4', '/proc/sysrq-trigger'] });
    await createMachinePower({ system: sys, log: quiet }).start('force-restart');
    assert.deepStrictEqual(sys.calls[0], ['trigger', 'sub']);
  }

  // Windows: shutdown.exe, /f only when forced. macOS: unsupported.
  {
    const sys = fakeSystem({ platform: 'win32' });
    await createMachinePower({ system: sys, log: quiet }).start('force-restart');
    assert.deepStrictEqual(sys.calls, [['run', 'shutdown /r /f /t 0']]);
    assert.strictEqual(createMachinePower({ system: fakeSystem({ platform: 'darwin' }), log: quiet }).status().supported, false);
  }

  // One at a time.
  {
    let release;
    const gate = new Promise((r) => { release = r; });
    const sys = fakeSystem();
    sys.sleep = () => gate;
    const p = createMachinePower({ system: sys, log: quiet });
    const first = p.start('force-restart');
    assert.ok(first);
    assert.strictEqual(p.start('force-restart'), null);
    release();
    await first;
  }

  // ---- the route --------------------------------------------------------------

  function call(method, body, headers = {}) {
    const req = new EventEmitter();
    req.method = method;
    req.headers = { host: '127.0.0.1:7000', ...headers };
    req.resume = () => {};
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; } };
    return new Promise((resolve) => {
      const sendJson = (_res, status, json) => resolve({ status, json });
      let started = 0;
      const power = { status: () => ({ supported: true, platform: 'linux', last: null }), start: () => { started += 1; return Promise.resolve(); } };
      const answered = handle(req, res, new URL('http://x/api/machine/power'), { sendJson, power, machine: 'box', env: {} });
      assert.ok(answered);
      process.nextTick(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
      resolve.started = () => started;
    });
  }
  const guard = { 'content-type': 'application/json', 'x-termhub': '1' };

  assert.strictEqual(handle({ method: 'GET', headers: {} }, {}, new URL('http://x/api/other'), { sendJson: () => {} }), false);
  assert.strictEqual((await call('GET')).status, 200);
  assert.strictEqual((await call('GET')).json.machine, 'box');
  assert.strictEqual((await call('POST', { action: 'restart', confirm: 'box' })).status, 415);
  assert.strictEqual((await call('POST', { action: 'restart', confirm: 'box' }, { 'content-type': 'application/json' })).status, 403);
  assert.strictEqual((await call('POST', { action: 'restart', confirm: 'box' }, { ...guard, origin: 'https://evil.example' })).status, 403);
  assert.strictEqual((await call('POST', { action: 'restart', confirm: 'not-box' }, guard)).status, 400);
  assert.strictEqual((await call('POST', { action: 'restart', confirm: 'box' }, guard)).status, 202);
  assert.strictEqual((await call('DELETE')).status, 405);

  console.log('machinePower: ok');
})().catch((e) => { console.error(e); process.exit(1); });
