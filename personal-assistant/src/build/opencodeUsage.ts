'use strict';

// Live OpenCode Go subscription limits for Run's sidebar: the 5-hour (rolling),
// weekly and monthly allowance, each a percent used with its reset time.
// Source: GET https://opencode.ai/inference/go/v1/usage (documented at
// opencode.ai/docs/go) with the Go API key opencode itself uses
// (auth.json's "opencode-go".key under ~/.local/share/opencode; PA_OPENCODE_GO_KEY
// overrides, PA_OPENCODE_AUTH overrides the file). The key is re-read per fetch,
// sent only to that URL, and never logged or returned. Failures are
// {ok: false, reason} — an expired key says so in plain words.
//
//   opencodeUsage() → {ok, meters: [{kind, label, percent, resets_at, severity, limited}], fetched_at}
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS.

type Json = import('../types.ts').Json;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { logger } = require('../log.ts');
const { severityOf } = require('./usage.ts');

const log = logger('build');
const URL_GO_USAGE = 'https://opencode.ai/inference/go/v1/usage';
const TTL_MS = 60_000;
const TIMEOUT_MS = 8_000;

const ORDER = [['rolling', 'session', '5-hour session'], ['weekly', 'weekly', 'Weekly'], ['monthly', 'monthly', 'Monthly']] as const;

const iso = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

/**
 * Pure: the Go usage payload → meters. Each of rolling / weekly / monthly is
 * {status, percent (0-100), resetsAt}; it may sit at the top level or under
 * `usage` / `meters`. A meter without a numeric percent is skipped.
 */
function parseGoUsage(raw: unknown): Json[] {
  const top = (raw && typeof raw === 'object' ? raw : {}) as Json;
  const o = [top, top.usage, top.meters].find((x) => x && typeof x === 'object' && (x.rolling || x.weekly || x.monthly)) || {};
  const meters: Json[] = [];
  for (const [field, kind, label] of ORDER) {
    const m = o[field];
    const p = typeof m?.percent === 'number' && Number.isFinite(m.percent) ? Math.max(0, Math.round(m.percent * 10) / 10) : null;
    if (p == null) continue;
    const limited = m.status === 'rate-limited';
    meters.push({ kind, label, percent: p, resets_at: iso(m.resetsAt ?? m.resets_at), severity: limited ? 'critical' : severityOf(p, null), limited });
  }
  return meters;
}

/** The Go API key, or null. Never logged. */
function goKey(): string | null {
  const cfg = require('../config.ts');
  const env = cfg.env('PA_OPENCODE_GO_KEY');
  if (env) return env;
  try {
    const file = cfg.env('PA_OPENCODE_AUTH') || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'auth.json');
    const k = JSON.parse(fs.readFileSync(file, 'utf8'))?.['opencode-go']?.key;
    return typeof k === 'string' && k ? k : null;
  } catch {
    return null;
  }
}

async function fetchOnce(): Promise<Json> {
  const k = goKey();
  const now = new Date().toISOString();
  if (!k) return { ok: false, reason: 'no OpenCode Go key found (opencode auth login)', fetched_at: now };
  try {
    const res = await fetch(URL_GO_USAGE, { headers: { Authorization: `Bearer ${k}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      let code = '';
      try { code = String(((await res.json()) as Json)?.error?.code || ''); } catch { /* no body */ }
      const reason = code === 'api_key_expired' ? 'OpenCode Go key expired — make a new one at opencode.ai/console'
        : res.status === 401 ? 'OpenCode Go key rejected'
        : res.status === 403 ? 'no active OpenCode Go subscription for this key'
        : `usage endpoint answered ${res.status}`;
      return { ok: false, reason, fetched_at: now };
    }
    const meters = parseGoUsage(await res.json());
    if (!meters.length) return { ok: false, reason: 'usage payload had no limits', fetched_at: now };
    return { ok: true, meters, fetched_at: now };
  } catch (e) {
    log.warn('opencode go usage fetch failed', { message: (e as Error).message });
    return { ok: false, reason: 'usage endpoint unreachable', fetched_at: now };
  }
}

let cache: { at: number; value: Json } | null = null;
let inflight: Promise<Json> | null = null;

/** The Go limits, cached a minute (failures too); a burst shares one call. */
async function opencodeUsage(): Promise<Json> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.value;
  inflight ??= fetchOnce().then((value) => {
    cache = { at: Date.now(), value };
    return value;
  }).finally(() => { inflight = null; });
  return inflight;
}

function resetCache() {
  cache = null;
  inflight = null;
}

module.exports = { opencodeUsage, parseGoUsage, resetCache, URL_GO_USAGE };
