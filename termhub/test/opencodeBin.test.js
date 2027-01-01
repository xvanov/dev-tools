'use strict';

// termhub finds opencode the way the personal assistant does (lib/opencodeBin.ts):
// OPENCODE_BIN (environment, then the .env files), else ~/.opencode/bin/opencode when
// it exists, else PATH.
//
//   node test/opencodeBin.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { opencodeBin, parseMajor } = require('../lib/opencodeBin.ts');

const home = path.join(os.tmpdir(), 'no-such-home');
const own = path.join(home, '.opencode', 'bin', 'opencode');
const ownWin = path.join(home, '.opencode', 'bin', 'opencode.exe');
const onPath = (name) => `/usr/bin/${name}`;
const nowhere = () => null;
const at = (...files) => (p) => files.includes(p);

// Unset: ~/.opencode/bin first, then PATH, then nothing
assert.strictEqual(opencodeBin({ env: {}, files: [], home, platform: 'linux', exists: at(own), onPath }), own);
assert.strictEqual(opencodeBin({ env: {}, files: [], home, platform: 'win32', exists: at(ownWin), onPath }), ownWin);
assert.strictEqual(opencodeBin({ env: {}, files: [], home, platform: 'linux', exists: at(), onPath }), '/usr/bin/opencode');
assert.strictEqual(opencodeBin({ env: {}, files: [], home, platform: 'linux', exists: at(), onPath: nowhere }), null);

// Set: the environment, else a .env file; either beats both fallbacks
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-opencode-bin-'));
try {
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'OPENCODE_BIN=/opt/opencode/bin/opencode\n');
  assert.strictEqual(opencodeBin({ env: {}, files: [file], home, platform: 'linux', exists: at(own), onPath }), '/opt/opencode/bin/opencode');
  assert.strictEqual(opencodeBin({ env: { OPENCODE_BIN: '/env/opencode' }, files: [file], home, platform: 'linux', exists: at(own), onPath }), '/env/opencode');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

// The major version decides whether termhub may splice `--port` in (v1 only; v2 rejects it)
assert.strictEqual(parseMajor('opencode v2.4.5\n'), 2);
assert.strictEqual(parseMajor('1.18.15'), 1);
assert.strictEqual(parseMajor(''), null);
assert.strictEqual(parseMajor('garbage'), null);

console.log('opencodeBin: ok');
