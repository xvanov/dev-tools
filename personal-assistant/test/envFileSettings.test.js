'use strict';

// Settings that used to be read from process.env alone now go through the config
// loader (src/config.ts): a line in personal-assistant/.env or the repo's .env
// takes effect, and the environment still wins over it. config.useEnvFiles points
// the loader at a throwaway .env, standing in for the two a running stack reads.
//
//   node test/envFileSettings.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-env-file-settings-'));
const toolEnv = path.join(dir, 'tool.env');
const repoEnv = path.join(dir, 'repo.env');
const NAMES = ['PA_PASSKEYS', 'PA_PASSKEY_RP_ID', 'PA_PASSKEY_ORIGINS', 'PA_PASSKEY_SESSION_MIN', 'PA_PASSKEY_SESSION_MAX_HOURS',
  'PA_PASSKEY_STEPUP_SEC', 'PA_DISPATCH_PORT', 'PA_BUILD_COST_CAP_USD', 'PA_BUILD_WALL_CAP_MIN', 'PA_BUILD_IDLE_AFTER_S',
  'PA_BUILD_ASK_TIMEOUT_MIN', 'PA_BUILD_MAX_CHILDREN'];
for (const k of NAMES) delete process.env[k];

fs.writeFileSync(toolEnv, [
  'PA_PASSKEYS=on',
  'PA_PASSKEY_RP_ID=jarvis.example.ts.net',
  'PA_PASSKEY_SESSION_MIN=45',
  'PA_PASSKEY_SESSION_MAX_HOURS=6',
  'PA_PASSKEY_STEPUP_SEC=90',
  'PA_DISPATCH_PORT=7399',
  'PA_BUILD_COST_CAP_USD=12.5',
  'PA_BUILD_ASK_TIMEOUT_MIN=30',
  '',
].join('\n'));
// The repo's .env: read after the tool's, so its PA_BUILD_COST_CAP_USD loses.
fs.writeFileSync(repoEnv, 'PA_BUILD_COST_CAP_USD=99\nPA_BUILD_WALL_CAP_MIN=45\nPA_BUILD_MAX_CHILDREN=3\n');

const cfg = require('../src/config.ts');
const passkeys = require('../src/auth/settings.ts');
const build = require('../src/build/index.ts');
const messages = require('../src/build/messages.ts');
const tree = require('../src/build/tree.ts');

// Nothing in the files: the defaults.
const restore = cfg.useEnvFiles([]);
assert.strictEqual(passkeys.enabled(), false);
assert.strictEqual(build.DEFAULTS().costCapUsd, 5);
assert.strictEqual(build.DEFAULTS().wallCapMin, 120);
restore();

const back = cfg.useEnvFiles([toolEnv, repoEnv]);
try {
  // Passkeys
  assert.strictEqual(passkeys.enabled(), true, 'PA_PASSKEYS=on in .env turns passkeys on');
  const s = passkeys.settings();
  assert.strictEqual(s.enabled, true);
  assert.strictEqual(s.rpId, 'jarvis.example.ts.net');
  assert.strictEqual(s.idleMs, 45 * 60_000);
  assert.strictEqual(s.hardMs, 6 * 3600_000);
  assert.strictEqual(s.stepUpMs, 90_000);
  assert.deepStrictEqual(s.origins, ['http://localhost:7399', 'http://127.0.0.1:7399'], 'PA_DISPATCH_PORT from .env');

  // Build caps: the tool's .env over the repo's, either over the default
  const d = build.DEFAULTS();
  assert.strictEqual(d.costCapUsd, 12.5, "the tool's .env wins over the repo's");
  assert.strictEqual(d.wallCapMin, 45, "the repo's .env when the tool's has none");
  assert.strictEqual(d.idleAfterS, 240, 'unset anywhere: the default');
  assert.strictEqual(messages.askTimeoutMs(), 30 * 60_000);
  assert.strictEqual(tree.MAX_CHILDREN(), 3);

  // The environment still wins over both files
  process.env.PA_PASSKEYS = 'off';
  process.env.PA_BUILD_COST_CAP_USD = '2';
  assert.strictEqual(passkeys.enabled(), false, 'the environment wins over .env');
  assert.strictEqual(build.DEFAULTS().costCapUsd, 2);
} finally {
  for (const k of NAMES) delete process.env[k];
  back();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('envFileSettings: ok');
