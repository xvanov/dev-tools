'use strict';

// PA_AUDIO_SPEAKER reaches audio/capture.py the way PA_AUDIO_MIC does: the Linux
// capture unit carries both (linux/units.js), and capture.py itself falls back to
// personal-assistant/.env and the repo's .env (audio/paths.py setting), which is
// all a Windows scheduled task gives it. The Python half needs a Python 3 on PATH
// (stdlib only); skipped without one.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const units = require('../linux/units');
const tpl = fs.readFileSync(path.join(__dirname, '..', 'linux', 'pa-capture@.service'), 'utf8');
const base = { DIR: '/pa', NODE: '/n', PY: '/py', AUDIO_DIR: '/a', PAUSE_FILE: '/p', ROLL_FILE: '/r', ROLL_MINUTES: 15, SAMPLE_RATE: 16000, MIC_ENV: '' };

// The unit: set, both lines are there (escaped for systemd); unset, a comment.
for (const k of ['PA_AUDIO_MIC', 'PA_AUDIO_SPEAKER']) delete process.env[k];
process.env.PA_AUDIO_SPEAKER = 'Jabra|50% "desk"';
process.env.PA_AUDIO_MIC = 'headset';
const v = units.values();
assert.strictEqual(v.SPEAKER_ENV, 'Environment="PA_AUDIO_SPEAKER=Jabra|50%% \\"desk\\""');
const out = units.render(tpl, { ...base, MIC_ENV: v.MIC_ENV, SPEAKER_ENV: v.SPEAKER_ENV });
assert.ok(out.includes('Environment="PA_AUDIO_MIC=headset"\nEnvironment="PA_AUDIO_SPEAKER=Jabra|50%% \\"desk\\""\n'), out);
delete process.env.PA_AUDIO_SPEAKER;
delete process.env.PA_AUDIO_MIC;
assert.strictEqual(units.values().SPEAKER_ENV, '# PA_AUDIO_SPEAKER unset: the default output');

const py = ['python', 'python3', 'py'].find((c) => spawnSync(c, ['-c', 'pass']).status === 0);
if (!py) {
  console.log('captureSpeaker: no python on PATH, the capture half skipped');
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-capture-speaker-'));
try {
  const tool = path.join(dir, 'tool.env');
  const repo = path.join(dir, 'repo.env');
  fs.writeFileSync(tool, "PA_AUDIO_SPEAKER='Realtek.*Speakers'\nPA_AUDIO_MIC=\n");
  fs.writeFileSync(repo, 'PA_AUDIO_SPEAKER=ignored\nPA_AUDIO_MIC=Jabra\n');
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'audio'))})
import paths
files = ${JSON.stringify([tool, repo])}
print(json.dumps([
    paths.setting('PA_AUDIO_SPEAKER', '', {}, files),
    paths.setting('PA_AUDIO_MIC', 'headset|hands-free', {}, files),
    paths.setting('PA_AUDIO_SPEAKER', '', {'PA_AUDIO_SPEAKER': 'env wins'}, files),
    paths.setting('PA_AUDIO_SPEAKER', '', {}, []),
]))
`;
  const r = spawnSync(py, ['-I', '-c', script], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  // An empty line in the first file blanks the second's, then the default applies: as in src/config.ts.
  assert.deepStrictEqual(JSON.parse(r.stdout), ['Realtek.*Speakers', 'headset|hands-free', 'env wins', '']);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('captureSpeaker: ok');
