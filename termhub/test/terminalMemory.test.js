'use strict';

// watchdog/terminal-memory.sh: which processes it treats as dev servers, and when it steps
// in. Dry run against a fake cgroup directory, so nothing is moved or stopped.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

if (process.platform !== 'linux') { console.log('terminalMemory: skipped (Linux only)'); process.exit(0); }

const SCRIPT = path.join(__dirname, '..', 'watchdog', 'terminal-memory.sh');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-tm-'));
const js = 'setTimeout(() => {}, 30000)';
for (const f of ['next', 'vite', 'other.js']) fs.writeFileSync(path.join(dir, f), js);

const kids = [];
const node = (...args) => { const c = spawn(process.execPath, args, { stdio: 'ignore' }); kids.push(c); return c.pid; };
const run = (mode) => {
  const r = spawnSync('bash', [SCRIPT, mode], {
    encoding: 'utf8',
    env: { ...process.env, TERMHUB_TM_DRY_RUN: '1', TERMHUB_TM_CGROUP: dir, TERMHUB_DATA_DIR: dir, TERMHUB_WATCHDOG_DISABLED: '' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
};
const memory = (current, stalled) => {
  fs.writeFileSync(path.join(dir, 'memory.high'), '7516192768\n');
  fs.writeFileSync(path.join(dir, 'memory.current'), `${current}\n`);
  fs.writeFileSync(path.join(dir, 'memory.pressure'),
    `some avg10=0.00 avg60=${stalled} avg300=0.00 total=1\nfull avg10=0.00 avg60=${stalled} avg300=0.00 total=1\n`);
};

setTimeout(() => {
  try {
    const next = node(path.join(dir, 'next'), 'dev');
    const vite = node(path.join(dir, 'vite'));
    const others = [
      node(path.join(dir, 'next'), 'build'),
      node(path.join(dir, 'vite'), 'build'),
      node(path.join(dir, 'other.js'), 'please run next dev'),
    ];
    spawnSync('sleep', ['0.5']);
    fs.writeFileSync(path.join(dir, 'cgroup.procs'), [next, vite, ...others].join('\n') + '\n');

    const moved = run('corral');
    for (const p of [next, vite]) assert.match(moved, new RegExp(`would move ${p}\\b`));
    for (const p of others) assert.doesNotMatch(moved, new RegExp(`would move ${p}\\b`));

    memory(8025956352, '78.39');   // the numbers of the 2026-12-28 freeze
    assert.match(run('relieve'), /throttled \(stalled 78%.*Left alone/, 'small servers are not to blame');
    memory(8025956352, '3.00');
    assert.strictEqual(run('relieve'), '', 'over the limit but not stalled');
    memory(2000000000, '78.39');
    assert.strictEqual(run('relieve'), '', 'stalled, but not by this limit');
    const health = spawnSync('bash', [path.join(__dirname, '..', 'watchdog', 'machine-health.sh'), '--print'], {
      encoding: 'utf8', env: { ...process.env, TERMHUB_DATA_DIR: dir },
    });
    assert.strictEqual(health.status, 0, health.stderr);
    for (const k of ['memory', 'disk', 'inodes', 'services']) assert.match(health.stdout, new RegExp(`^(ok|BAD) +${k} `, 'm'));
    console.log('terminalMemory: ok');
  } finally {
    for (const k of kids) k.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 0);
