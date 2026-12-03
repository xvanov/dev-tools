'use strict';

// The voice port is one setting: voice/server.py listens where the dashboard calls
// (config.voice.url). PA_VOICE_PORT, else PA_VOICE_URL's port, else 47830, each from
// the environment and then the .env files; the dashboard's URL defaults to that port.
// The Python half needs a Python 3 on PATH (stdlib only); skipped without one.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// The dashboard side: config.voice.url, resolved at load, so in a child process.
const voiceUrl = (env) => {
  const r = spawnSync(process.execPath, ['-e', "process.stdout.write(require('./src/config.ts').config.voice.url)"], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, PA_TESTING: '1', PA_VOICE_URL: '', PA_VOICE_PORT: '', ...env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
};
assert.strictEqual(voiceUrl({}), 'http://127.0.0.1:47830', 'the default is unchanged');
assert.strictEqual(voiceUrl({ PA_VOICE_PORT: '47900' }), 'http://127.0.0.1:47900', 'PA_VOICE_PORT moves the URL too');
assert.strictEqual(voiceUrl({ PA_VOICE_URL: 'http://127.0.0.1:48000/', PA_VOICE_PORT: '47900' }), 'http://127.0.0.1:48000');
assert.strictEqual(voiceUrl({ PA_VOICE_URL: 'off' }), '');

const py = ['python', 'python3', 'py'].find((c) => spawnSync(c, ['-c', 'pass']).status === 0);
if (!py) {
  console.log('voicePort: no python on PATH, the server half skipped');
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-voice-port-'));
try {
  const tool = path.join(dir, 'tool.env');
  const repo = path.join(dir, 'repo.env');
  fs.writeFileSync(tool, '# the PA\'s own\nPA_VOICE_URL="http://127.0.0.1:47911"\n');
  fs.writeFileSync(repo, 'PA_VOICE_PORT=47922\n');
  const cases = [
    ['{}', '[]', 47830],
    ["{'PA_VOICE_PORT': '47900'}", '[]', 47900],
    ["{'PA_VOICE_URL': 'http://127.0.0.1:47901'}", '[]', 47901],
    ["{'PA_VOICE_URL': 'http://127.0.0.1:47901', 'PA_VOICE_PORT': '47902'}", '[]', 47902],
    ["{'PA_VOICE_URL': 'http://localhost'}", '[]', 47830],
    ["{'PA_VOICE_URL': 'off'}", '[]', 47830],
    ['{}', JSON.stringify([tool]), 47911],
    ['{}', JSON.stringify([tool, repo]), 47922],
    ["{'PA_VOICE_URL': 'http://127.0.0.1:47901'}", JSON.stringify([tool, repo]), 47922],
  ];
  const script = `
import sys
sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'voice'))})
import server
for environ, files in [${cases.map(([e, f]) => `(${e}, ${f})`).join(', ')}]:
    print(server.default_port(environ, files))
`;
  const r = spawnSync(py, ['-I', '-c', script], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.stdout.trim().split(/\r?\n/).map(Number), cases.map((c) => c[2]));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('voicePort: ok');
