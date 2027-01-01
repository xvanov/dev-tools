'use strict';

// Which opencode CLI termhub runs: OPENCODE_BIN (the environment, else termhub/.env,
// personal-assistant/.env or the repo's .env, lib/dotenv.ts PA_FILES), else
// ~/.opencode/bin/opencode when it exists (opencode's own installer puts it there, and a
// service's PATH often lacks it), else `opencode` on PATH. The same order the personal
// assistant uses (personal-assistant/src/build/harness.ts bin()); the tools share no
// code, so the few lines are repeated there.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

const fs = require('fs');
const os = require('os');
const path = require('path');

type Env = Record<string, string | undefined>;

/** The path to run, or null when there is none (unset, not under ~/.opencode, not on PATH). */
function opencodeBin({
  env = process.env,
  files = require('./dotenv.ts').PA_FILES,
  home = os.homedir(),
  platform = process.platform,
  exists = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  onPath = (name: string) => require('./shell.ts').findOnPath([name]),
}: { env?: Env; files?: string[]; home?: string; platform?: string; exists?: (p: string) => boolean; onPath?: (name: string) => string | null } = {}): string | null {
  const set = env.OPENCODE_BIN || (require('./dotenv.ts').lookup('OPENCODE_BIN', files) || {}).value;
  if (set) return set;
  const own = path.join(home, '.opencode', 'bin', platform === 'win32' ? 'opencode.exe' : 'opencode');
  if (exists(own)) return own;
  return onPath('opencode');
}

// opencode's major version, from `<bin> --version` ("opencode v2.4.5" -> 2), or null when it can't be read.
// opencode 2 dropped the TUI's own `--port`/`--hostname` server (the TUI now talks to one shared background
// service, with a different API), so lib/session.ts must not splice those flags into a v2 launch: v2 rejects
// them and the session never starts. Cached per binary and its mtime, so an upgrade under a running sessiond
// is noticed on the next launch.
const majorCache = new Map<string, { mtimeMs: number; major: number | null }>();
function opencodeMajor(bin: string | null = opencodeBin()): number | null {
  if (!bin) return null;
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(bin).mtimeMs; } catch { /* on PATH by bare name; cache by name alone */ }
  const hit = majorCache.get(bin);
  if (hit && hit.mtimeMs === mtimeMs) return hit.major;
  let major: number | null = null;
  try {
    const out = require('child_process').execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    major = parseMajor(out);
  } catch { /* unreadable: treat as unknown */ }
  majorCache.set(bin, { mtimeMs, major });
  return major;
}

/** Pure: the major version in `opencode --version` output ("opencode v2.4.5", "1.18.15"), or null. */
function parseMajor(out: string): number | null {
  const m = /\bv?(\d+)\.\d+(?:\.\d+)?/.exec(String(out || ''));
  return m ? Number(m[1]) : null;
}

module.exports = { opencodeBin, opencodeMajor, parseMajor };
