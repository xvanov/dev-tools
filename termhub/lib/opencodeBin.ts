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

module.exports = { opencodeBin };
