'use strict';

// PA_PASSKEYS and the PA dashboard's address reach termhub from a .env file, as they
// reach the PA (lib/dotenv.ts PA_FILES): the environment first, then the files in order.
//
//   node test/passkeyEnvFile.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPasskeyGate } = require('../lib/passkeyGate.ts');
const { dashboardUrl } = require('../lib/secretsApi.ts');
const dotenv = require('../lib/dotenv.ts');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-passkey-env-'));
const own = path.join(dir, 'termhub.env');
const pa = path.join(dir, 'pa.env');
try {
  fs.writeFileSync(own, 'TERMHUB_FRONT=node\n');
  fs.writeFileSync(pa, 'PA_PASSKEYS=on\nPA_DISPATCH_PORT=7399\n');
  const files = [own, pa];

  assert.strictEqual(createPasskeyGate({ env: {}, files }).enabled, true, 'PA_PASSKEYS=on in a .env turns the gate on');
  assert.strictEqual(createPasskeyGate({ env: { PA_PASSKEYS: 'off' }, files }).enabled, false, 'the environment wins');
  assert.strictEqual(createPasskeyGate({ env: {} }).enabled, false, 'no files, no variable: off');

  assert.strictEqual(dashboardUrl({}, files), 'http://127.0.0.1:7399');
  assert.strictEqual(dashboardUrl({ PA_DISPATCH_PORT: '7301' }, files), 'http://127.0.0.1:7301');
  assert.strictEqual(dashboardUrl({ PA_DISPATCH_URL: 'http://pa.example:1' }, files), 'http://pa.example:1');
  assert.strictEqual(dashboardUrl({}, []), 'http://127.0.0.1:7300');

  // The real list: termhub's own file, then the PA's, then the repo's.
  assert.deepStrictEqual(dotenv.PA_FILES.map((f) => path.relative(path.join(__dirname, '..', '..'), f).replace(/\\/g, '/')),
    ['termhub/.env', 'personal-assistant/.env', '.env']);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('passkeyEnvFile: ok');
