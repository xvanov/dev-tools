'use strict';

// The core four of a Build run — context, model, prompt, tools — as observed, not as configured
// (docs/native/CORE-FOUR.md, D34). Build is the out-loop agent: here we only look; what the run
// launches with is set by its profile (src/build/profiles.ts).
//
// The source is termhub: GET /api/sessions/<session_id>/core-four on the run's machine
// (termhub/lib/coreFour/). Its sessiond proxies the run's API calls, so it has the system prompt
// and tool list exactly as sent, per request model/effort/usage/speed, and the transcript tally.
// It answers from its saved capture after the session closed, for 30 days.
//
//   view(run, variant?)      the termhub view (or one variant in full), null when termhub has none
//   snapshot(run, track, dir) at the end of a run (track.ts archive): <dir>/core-four/ gets
//                            context.md, model.md, system-prompt.md, tools.md (ia3-1's formats,
//                            rendered by termhub's GET /api/core-four/dump for either harness, D37)
//                            capture.json and memory.json (memory & skills), so the four outlive termhub's 30 days and feed the
//                            profile eval.
//   dumpQuery(run)           pure: that route's query for a run (null when the run has no session).
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const path = require('path');
const { logger } = require('../log.ts');

const log = logger('build');

/** The termhub view of a run's session, or one variant in full; null when termhub has nothing (old termhub, no session). */
async function view(run: Row, variant: string | null = null): Promise<Json | null> {
  if (!run || !run.session_id) return null;
  const hub = require('../dispatch/termhub.ts').forMachine(run.machine);
  const q = variant ? `?variant=${encodeURIComponent(variant)}` : '';
  try {
    return await hub.api(`/api/sessions/${encodeURIComponent(String(run.session_id))}/core-four${q}`, { timeoutMs: 8_000 });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status !== 404) log.warn('core four: termhub did not answer', { run: run.id, message: (err as Error).message });
    return null;
  }
}

/** Pure: the dump route's query for a run, either harness (agent_session: the Claude session uuid or opencode's `ses_…`). */
function dumpQuery(run: Row): string | null {
  const harness = require('./harness.ts').harnessOf(run);
  const ses = String(run.claude_session || '');
  if (!run.session_id || !ses || (harness === 'opencode' && !ses.startsWith('ses_'))) return null;
  const q = new URLSearchParams({ harness, agent_session: ses, capture: String(run.session_id), cwd: String(run.cwd || '') });
  // termhub before D37 knew only opencode runs, as ?opencode=<ses_…>; harmless to a newer one.
  if (harness === 'opencode') q.set('opencode', ses);
  return q.toString();
}

const FILES = ['context.md', 'model.md', 'system-prompt.md', 'tools.md'];

/**
 * At the end of a run: write the four into the run folder, as termhub renders them for any closed session
 * (GET /api/core-four/dump, both harnesses; one renderer, termhub's). Never throws. When termhub does not
 * answer (down, or too old), the capture is still kept when the view has one, with a warning.
 */
async function snapshot(run: Row, _track: Json | null, dir: string): Promise<string | null> {
  try {
    const out = path.join(dir, 'core-four');
    const q = dumpQuery(run);
    const hub = require('../dispatch/termhub.ts').forMachine(run.machine);
    const got = q ? await hub.api(`/api/core-four/dump?${q}`, { timeoutMs: 90_000 }).catch((err: Error) => { log.warn('core four: termhub could not render the run', { run: run.id, message: err.message }); return null; }) : null;
    const v = await view(run);
    const main = v?.capture?.main ? await view(run, v.capture.main) : null;
    const files = got?.files && typeof got.files === 'object' ? FILES.filter((name) => typeof got.files[name] === 'string') : [];
    if (!files.length && !v?.capture) {
      log.warn('core four: nothing to keep for the run (termhub had no dump and no capture)', { run: run.id });
      return null;
    }
    fs.mkdirSync(out, { recursive: true });
    for (const name of files) fs.writeFileSync(path.join(out, name), got.files[name]);
    if (!files.length) log.warn('core four: termhub did not render the four; keeping the capture only', { run: run.id });
    if (v?.capture) fs.writeFileSync(path.join(out, 'capture.json'), JSON.stringify({ capture: v.capture, main }, null, 2));
    // Memory & skills (termhub/lib/coreFour/memory.ts): what reached the agent between calls, kept past termhub's 30 days.
    if (v?.memory) fs.writeFileSync(path.join(out, 'memory.json'), JSON.stringify(v.memory, null, 2));
    return out;
  } catch (err) {
    log.warn('core four: could not write the snapshot', { run: run.id, message: (err as Error).message });
    return null;
  }
}

module.exports = { view, snapshot, dumpQuery };
