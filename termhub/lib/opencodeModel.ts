'use strict';

// Reads which model an `opencode` session is currently using. Unlike Claude
// Code, opencode has no local transcript file we can just tail — its sessions
// live in a SQLite DB and there's no flag to pin a fresh session's id up front
// (`-s/--session` only continues an EXISTING one). So termhub has to go
// through opencode's own CLI: discover the session id by asking `opencode
// session list` (scoped to the terminal's directory) shortly after spawn, then
// periodically `opencode export <id>` to read its current model. Both are real
// subprocess spawns of a bun-compiled binary (~1.4s each, measured) — too slow
// to call on every UI poll, so callers must throttle (see lib/session.js).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

/** JSON read or built key by key (lib/types.ts): loose until its producer is TypeScript. */
type Json = import('./types.ts').Json;

const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { opencodeBin } = require('./opencodeBin.ts');

const execFileP = promisify(execFile);

// opencode always reports `directory` in native-OS form (backslashes on
// Windows) regardless of how a path was spelled when opencode was launched —
// confirmed live: a cwd passed with forward slashes still came back
// backslash-separated, so a strict string compare silently matched nothing.
// path.normalize() also converts separators on Windows, so this closes both.
function normPath(p: any) {
  return path.normalize(String(p)).replace(/[\\/]+$/, '');
}

let binPath: any; // resolved once and cached (lib/opencodeBin.ts) — null means "no opencode found"
function resolveBin() {
  if (binPath === undefined) binPath = opencodeBin();
  return binPath;
}

// The Windows npm install is a `.cmd` shim; CreateProcess can't launch that
// directly (confirmed: throws EINVAL without a shell), so route through a
// shell only where that's actually necessary: not for an .exe (~/.opencode/bin).
function run(args: any, cwd: any) {
  const bin = resolveBin();
  if (!bin) return Promise.reject(new Error('opencode not found (OPENCODE_BIN, ~/.opencode/bin, PATH)'));
  return execFileP(bin, args, { cwd, shell: process.platform === 'win32' && !/\.exe$/i.test(bin), timeout: 10000, windowsHide: true });
}

async function listSessions(cwd: any) {
  const { stdout } = await run(['session', 'list', '--format', 'json'], cwd);
  const parsed = JSON.parse(stdout);
  return Array.isArray(parsed) ? parsed : [];
}

// Best-effort correlation: find the newest session opencode recorded for this
// exact directory, created no earlier than shortly before we spawned the PTY.
//
// opencode doesn't create a session record on launch — only once the user
// sends its first message (confirmed live: an idle, freshly-spawned session is
// simply absent from `session list` even after several seconds). So this can't
// give up after a short fixed window the way it might for a slow-starting
// process: a user who reads the welcome screen for a minute before typing
// anything would otherwise never get a model badge. Instead: a quick burst of
// retries to catch the common case fast, then settle into indefinite slow
// polling for as long as the terminal stays open and unattributed. Each check
// is a real ~1.4s subprocess spawn, so the slow interval keeps that cheap over
// a long-lived idle terminal. Only stops early when found or aborted (session
// killed — see lib/session.js's kill()).
const DISCOVERY_BURST_MS = [2000, 3000, 5000, 8000, 12000, 20000];
const DISCOVERY_IDLE_INTERVAL_MS = 30000;
const CREATED_SKEW_MS = 5000; // opencode's own timestamp can lag our spawn call slightly

async function discoverSessionId(cwd: any, spawnedAtMs: any, isAborted: any) {
  const targetDir = normPath(cwd);
  const delays = DISCOVERY_BURST_MS[Symbol.iterator]();
  while (!isAborted()) {
    const next = delays.next();
    await new Promise<any>((r) => setTimeout(r, next.done ? DISCOVERY_IDLE_INTERVAL_MS : next.value));
    if (isAborted()) return null;
    try {
      const sessions = await listSessions(cwd);
      const candidates = sessions.filter((s) => normPath(s.directory) === targetDir && s.created >= spawnedAtMs - CREATED_SKEW_MS);
      if (candidates.length) {
        candidates.sort((a, b) => b.created - a.created);
        return candidates[0].id;
      }
    } catch {
      // opencode not installed, or a transient error — keep trying
    }
  }
  return null;
}

// `export` prints the JSON on stdout; slicing from the first `{` is a cheap
// guard against any incidental preamble text without needing to special-case it.
async function getModel(cwd: any, sessionId: any) {
  try {
    const { stdout } = await run(['export', sessionId], cwd);
    const json = JSON.parse(stdout.slice(stdout.indexOf('{')));
    const model = json && json.info && json.info.model;
    return model && model.id ? { id: model.id, providerID: model.providerID || null } : null;
  } catch {
    return null;
  }
}

// "big-pickle" -> "Big Pickle". opencode spans 75+ providers with no shared
// naming convention (unlike Claude's predictable claude-<family>-<version>), so
// this is deliberately generic rather than trying to parse a family/version out
// of it — matches the humanized name opencode's own TUI footer shows.
function formatModelLabel(id: any) {
  if (!id) return null;
  return id.split(/[-_]+/).filter(Boolean).map((w: any) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

module.exports = { discoverSessionId, getModel, formatModelLabel };
