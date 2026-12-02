'use strict';

// termhub session supervisor (sessiond) — the PERSISTENT tier.
//
// Owns this machine's terminals: the `sessions` Map, the screen mirror, and the
// archive. The PTYs themselves live in ptyd (the only host). It hosts the JSON
// API and the terminal WebSocket but does NOT serve the web UI — that's the
// swappable `front` tier, which proxies to this process. Because routine updates
// only restart the front, and a sessiond restart adopts the terminals ptyd still
// has, those sessions survive both.
//
// Binds LOOPBACK ONLY (127.0.0.1) and is never exposed directly; reach it only
// through the front, which is published on the tailnet via Tailscale Serve.
//
//     node sessiond.js            # listens on 127.0.0.1:$TERMHUB_SESSIOND_PORT (7010)
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

/** JSON read or built key by key (lib/types.ts): loose until its producer is TypeScript. */
type Json = import('./lib/types.ts').Json;

const fs = require('fs');
const http = require('http');
const os = require('os');
const { URL } = require('url');
const { WebSocketServer } = require('ws');

const { Session } = require('./lib/session.ts');
const recents = require('./lib/recents.ts');
const archive = require('./lib/archive.ts');
const { restoreClaudeCommand, restoreOpencodeCommand, restoreCursorCommand } = require('./lib/restore.ts');
const claudeCli = require('./lib/claudeCli.ts');
const { DEFAULT_SESSIOND_PORT, claimPidFile } = require('./lib/state.ts');
const { raiseToNormal } = require('./lib/priority.ts');
const { probeSessiond } = require('./lib/probe.ts');
const build = require('./lib/build.ts');
const { suggestDirs } = require('./lib/dirs.ts');
const { stageClipboardImage, clipboardTarget, probeClipboard } = require('./lib/clipboard.ts');
const { saveUploadedFile, saveImageAttachment } = require('./lib/uploads.ts');
const { applyInput } = require('./lib/sessionInput.ts');
const { parseLinks, mergeLinks } = require('./lib/sessionLinks.ts');
const tts = require('./lib/tts.ts');
const summarizer = require('./lib/summarize.ts');
const { VoiceHub, wakeWord: voiceWakeWord } = require('./lib/voiceHub.ts');
const { IdleHub, forwardSessionStates } = require('./lib/idleHub.ts');
const idleStore = require('./lib/idleStore.ts');
const { checkRequest, checkUpgrade, refuseUpgrade, learnSelfNamesAndWarn } = require('./lib/requestGuard.ts');
const { parseEnvSpec } = require('./lib/sessionEnv.ts');
const { parseNoRc } = require('./lib/shell.ts');
const ptydClient = require('./lib/ptydClient.ts');
const resources = require('./lib/resources.ts');
const coreFour = require('./lib/coreFour.ts');
const coreFourOpencode = require('./lib/coreFourOpencode.ts');
const coreFourDump = require('./lib/coreFourDump.ts');

/** What lib/coreFourDump.ts files() needs to render a live session's four. */
function dumpOptions(session: any, q: any = null) {
  const steer = session.coreFourSteer || {};
  const port = session._opencodeApi && session._opencodeApi.ready ? session.opencodePort : null;
  return {
    harness: session.kind, capture: session.id, cwd: session.cwd, agentSessionId: session.agentSessionId, port,
    transcript: session.kind === 'claude' ? session.transcriptFile() : null, tier: steer.tier || null,
    disabled: steer.tools ? Object.keys(steer.tools).filter((k) => steer.tools[k] === false) : [],
    full: q ? q.get('full') === '1' : false, reveal: q ? q.get('reveal') !== '0' : true,
  };
}
const DUMP_PARTS: Record<string, string> = { context: 'context.md', model: 'model.md', 'system-prompt': 'system-prompt.md', tools: 'tools.md' };

// A pasted/dropped image, base64-inflated in transit — cap comfortably above a
// full-screen screenshot (a few MB as PNG) while still bounding memory use.
const MAX_CLIPBOARD_IMAGE_BYTES = 15 * 1024 * 1024;

// Generic dropped/pasted files (PDFs, docs, …) run bigger than screenshots.
const MAX_UPLOAD_FILE_BYTES = 100 * 1024 * 1024;

// Anything past this in a /api/tts body is a mistake, not an announcement — the
// client is meant to send a summary. (lib/tts.js separately truncates what it
// actually speaks; this is only the "you clearly didn't mean this" guard.)
const MAX_TTS_REQUEST_CHARS = 4000;

const MACHINE_NAME = process.env.TERMHUB_MACHINE || os.hostname();
// Reported by /api/ping so "how long has this supervisor been up?" (and thus how
// many updates it has sat through) is answerable without reading logs.
const STARTED_AT = Date.now();

// ---- helpers --------------------------------------------------------------

function sendJson(res: any, status: any, body: any) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req: any) {
  return new Promise<any>((resolve, reject) => {
    let raw = '';
    req.on('data', (c: any) => { raw += c; if (raw.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e: any) { reject(e); } });
    req.on('error', reject);
  });
}

const mb = (n: any) => (n / (1024 * 1024)).toFixed(1);

// Raw binary body reader for uploads — readBody's 1MB cap and JSON parse are
// too small/wrong-shaped for a pasted screenshot. Over the cap it stops
// buffering and rejects, but does NOT tear the connection down: the caller
// still has to get a 413 onto the wire first (see sendTooLarge).
function readBinaryBody(req: any, maxBytes: any) {
  return new Promise<any>((resolve, reject) => {
    const chunks: any[] = [];
    let total = 0;
    let over = false;
    req.on('data', (c: any) => {
      if (over) return;                    // keep draining, stop keeping
      total += c.length;
      if (total > maxBytes) {
        over = true;
        chunks.length = 0;                 // release what we already buffered
        reject(new Error(`${mb(total)} MB is over the ${mb(maxBytes)} MB limit`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

// Answer 413 without tearing the connection down. Destroying the request (which
// is what the streaming guard used to do) kills the response with it: the
// browser gets an unexplained network error, and through the front — which is
// still piping the body upstream when the socket dies — it surfaces as a
// thoroughly misleading `502 sessiond unreachable: write ECONNRESET`.
//
// So we reply and then just drain whatever else the client sends. Nothing is
// buffered past the cap (see readBinaryBody), so an oversize body costs
// bandwidth, never memory, and Node's own requestTimeout bounds how long a
// client can dribble one at us.
function sendTooLarge(req: any, res: any, body: any) {
  sendJson(res, 413, body);
  req.resume();
}

// Refuse an oversized upload from its Content-Length rather than reading the
// whole thing first, so a phone doesn't spend two minutes uploading a file that
// was always going to be rejected. Only chunked bodies (no Content-Length) get
// as far as the streaming guard above.
function oversizeError(req: any, maxBytes: any) {
  const len = Number(req.headers['content-length']);
  if (!Number.isFinite(len) || len <= maxBytes) return null;
  return `${mb(len)} MB is over the ${mb(maxBytes)} MB limit`;
}

// The browser sends the filename URI-encoded (headers are latin-1 only, and
// filenames are routinely not). A malformed one is not worth failing over.
function uploadedName(req: any, fallback: any) {
  try {
    if (req.headers['x-file-name']) return decodeURIComponent(req.headers['x-file-name']);
  } catch {
    // malformed header — fall back to the default name
  }
  return fallback;
}

// Scrub a client-supplied string before it is printed into a terminal.
// session.notice() writes to the live PTY view AND appends to the replay
// buffer, so an escape sequence smuggled in through a filename doesn't just
// scribble on the screen once — it re-fires on every reconnect for the life of
// the session. `X-File-Name: <ESC>[2J<ESC>]0;PWNED<BEL>evil.png` cleared the
// screen and rewrote the window title, repeatedly. Strip C0/C1 controls (ESC
// among them) and cap the length so a 4000-character name can't flood the view.
function safeForNotice(value: any, max: number = 120) {
  const clean = String(value == null ? '' : value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

// Render a shell session's recorded history as a dim, commented block to print
// into a restored terminal — a reminder of what to re-run, not something the
// shell executes.
function renderHistoryNotice(history: any) {
  const dim = (s: any) => `\x1b[90m${s}\x1b[0m`;
  const lines = history.slice(-50).map((h: any) => dim('  ' + h));
  return dim('[termhub] restored — commands from the previous session (re-run as needed):')
    + '\r\n' + lines.join('\r\n');
}

// Print a warning into a freshly opened claude terminal when the machine's CLI
// is older than the version termhub is pinned to (see lib/claudeCli.js). This is
// the one moment the mismatch is actionable — the alternative is the user
// discovering it as "restore silently does nothing" days later. Fire-and-forget
// and cached, so it never delays the spawn; skipped entirely when the CLI is
// current or couldn't be located (a PATH quirk is not a version problem).
function warnIfClaudeCliStale(session: any) {
  if (session.kind !== 'claude') return;
  claudeCli.status().then((s: any) => {
    if (!s || s.satisfied || !s.installed) return;
    session.notice(`\x1b[33m[termhub] Claude CLI ${s.installed} is older than the pinned `
      + `${s.minVersion} — session restore and the model badge may not work. `
      + `Run \`${s.updateCommand}\`.\x1b[0m`);
  }).catch(() => { /* a warning must never break a session */ });
}

// Wire a session's lifecycle hooks to the on-disk archive.
function trackSession(session: any) {
  session.onExit = () => archive.patch(session.id, { endedAt: Date.now() });
  session.onInputLine = (line: any) => archive.addHistory(session.id, line);
}

// ptyd mode (TERMHUB_PTYD=1, lib/ptydClient.js): the terminals ptyd still hosts
// outlived the previous sessiond. Take them back under the same ids, with the
// archive's metadata (title, links, the agent's conversation id), so the
// sidebar, voice and idle tracking carry on as if nothing had restarted.
async function adoptPtydSessions(sessions: any) {
  const live = await ptydClient.listSessions();
  let n = 0;
  for (const info of live) {
    if (!info || !info.id || sessions.has(info.id)) continue;
    const entry = archive.get(info.id);
    const session = new Session({ adopt: { info, entry } });
    trackSession(session);
    sessions.set(session.id, session);
    if (!entry) archive.upsert(session.archiveEntry());
    else if (entry.endedAt && session.alive) archive.patch(session.id, { endedAt: null });
    n++;
  }
  if (n) console.log(`[sessiond] adopted ${n} terminal(s) from ptyd`);
  return n;
}

// ---- server factory -------------------------------------------------------

function createSessiond({ entry = 'sessiond', port: serverPort = DEFAULT_SESSIOND_PORT }: { entry?: any; port?: any } = {}) {
  const sessions = new Map();
  // Claude sessions started from here send their API calls through this port's /cf/<id>
  // (lib/coreFour.ts), so the core-four panel can show the exact prompt and tools.
  coreFour.setPort(Number(serverPort) || null);

  // Measures how long each agent session sits waiting on the human, logs it,
  // and pushes to the phone when it drags. Lives here, not in the front, because
  // only this tier sees every PTY — a tracker in the browser tier would stop
  // counting the moment the tab closed, which is exactly when it matters.
  const idle = new IdleHub(sessions);
  idle.start();
  // Flush the open episodes on a deliberate stop. A SIGKILL still costs
  // whatever hasn't been checkpointed (a minute at most, by design), but an
  // orderly shutdown shouldn't cost anything — and `restart-sessiond.ps1` is a
  // routine operation here, not an emergency.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => { try { idle.stop(); } catch { /* shutting down anyway */ } process.exit(0); });
  }
  process.once('beforeExit', () => { try { idle.stop(); } catch { /* ditto */ } });

  // The idle fields ride along on the poll the sidebar already makes rather
  // than earning a second one; `info()` stays the session's own business and
  // the hub decorates it.
  const listSessions = () => [...sessions.values()].map((s) => ({ ...s.info(), ...idle.decorate(s.id) }));
  // Archived entries whose session isn't currently live = restorable after a
  // reboot. History is trimmed for the list payload (polled every couple secs).
  const listRestorable = () => {
    const liveIds = new Set(sessions.keys());
    return archive.list()
      .filter((e: any) => !liveIds.has(e.id))
      .map((e: any) => ({
        id: e.id, title: e.title, cwd: e.cwd, command: e.command, kind: e.kind,
        links: e.links || null,
        created: e.created, endedAt: e.endedAt,
        history: Array.isArray(e.history) ? e.history.slice(-30) : [],
      }));
  };

  // Watches armed Claude sessions for finished turns and fans the result out to
  // /ws/voice clients. Lives in sessiond (not the front) so the "already
  // announced this turn" bookkeeping survives browser reloads and front swaps.
  const voice = new VoiceHub(sessions);
  voice.start();
  // Live session state for the sidebar (plan item E3): every idle-state change
  // (working / waiting on you / limited) and every exit goes out on the same
  // page-wide feed, so the page refreshes its list now instead of on its next
  // poll. The idle hub ticks once a second, which bounds the delay.
  forwardSessionStates(idle, voice);

  if (ptydClient.enabled()) {
    adoptPtydSessions(sessions).catch((err: any) => {
      const msg = err && err.message ? err.message : err;
      console.error(`[sessiond] ptyd is required and did not start: ${msg}`);
      console.error('[sessiond] node-pty was retired (Exit 5); there is no other PTY host.');
      process.exit(1);
    });
  }

  const server = http.createServer(async (req: any, res: any) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    // The same CSRF / DNS-rebinding guard the front applies (lib/requestGuard.js).
    // The front forwards Host, Origin and X-Termhub verbatim, so a proxied
    // request is judged identically; this copy is what protects sessiond's own
    // loopback port, which a browser on this machine can reach directly.
    // The core-four capture proxy (lib/coreFour.ts): a claude session's own API
    // traffic, streamed through unchanged. Before the guard: the caller is the
    // CLI, not a browser, and nothing here is under /api/.
    // ... and what the opencode plugin (opencode/jarvis-core-four.js) sends: the system prompt of
    // each model call, recorded with the tools opencode offers that model (lib/coreFourOpencode.ts).
    const recMatch = req.method === 'POST' ? /^\/cf\/([A-Za-z0-9_-]{1,64})\/_record$/.exec(pathname) : null;
    if (recMatch) {
      const session = sessions.get(recMatch[1]);
      const rec = await readBody(req).catch(() => null);
      if (!session || !rec || !Array.isArray(rec.system)) return sendJson(res, session ? 400 : 404, { error: 'not recorded' });
      let tools: any[] = [];
      if (session.opencodePort && rec.provider && rec.model) {
        tools = await coreFourOpencode.toolsFor(session.opencodePort, String(rec.provider), String(rec.model)).catch(() => []);
      }
      coreFour.record(session.id, coreFourOpencode.summarizeRecord(rec, tools));
      return sendJson(res, 204, {});
    }
    // The plugin asks for the session's steer before each new message (lib/coreFourOpencode.ts).
    const steerMatch = req.method === 'GET' ? /^\/cf\/([A-Za-z0-9_-]{1,64})\/_steer$/.exec(pathname) : null;
    if (steerMatch) {
      const session = sessions.get(steerMatch[1]);
      return sendJson(res, 200, (session && session.coreFourSteer) || {});
    }
    // The plugin's core_four tool: the session's four as markdown files (lib/coreFourDump.ts).
    const dumpCf = req.method === 'GET' ? /^\/cf\/([A-Za-z0-9_-]{1,64})\/_dump$/.exec(pathname) : null;
    if (dumpCf) {
      const session = sessions.get(dumpCf[1]);
      if (!session) return sendJson(res, 404, { error: 'no such session' });
      try { return sendJson(res, 200, { files: await coreFourDump.files(dumpOptions(session)) }); } catch (e: any) { return sendJson(res, 500, { error: e.message }); }
    }
    if (pathname.startsWith('/cf/') && coreFour.handleProxy(req, res, pathname, url.search, (id: string) => sessions.has(id))) return;

    const refused = checkRequest(req, pathname);
    if (refused) {
      sendJson(res, refused.status, { error: refused.error });
      req.resume();
      return;
    }

    try {
      // Liveness probe used by the front's /api/health (proves sessiond is up).
      //
      // It also carries IDENTITY, because "something answers on 7010" was not a
      // strong enough answer for the scripts: a `node server.js` (the dev
      // monolith, which binds the publish port AND a sessiond on the same port)
      // answered this happily, so an update declared sessiond healthy while the
      // real supervisor had never started. `entry` distinguishes them, `pid`
      // lets the updater confirm the process it spawned is the one replying, and
      // `commit` exposes the drift between the running supervisor and the
      // checkout (expected after an update — sessiond is deliberately not
      // restarted — but it must be visible, not inferred).
      if (req.method === 'GET' && pathname === '/api/ping') {
        return sendJson(res, 200, {
          ok: true,
          sessions: sessions.size,
          entry,
          pid: process.pid,
          port: serverPort,
          machine: MACHINE_NAME,
          commit: build.commit(),
          dirty: build.dirty(),
          startedAt: STARTED_AT,
          // Where the PTYs live. ptyd is the only host; a sessiond started without
          // TERMHUB_PTYD=1 (a test that has not pointed at one) reports unavailable.
          ptyHost: ptydClient.enabled() ? 'ptyd' : 'unavailable',
        });
      }

      if (req.method === 'GET' && pathname === '/api/info') {
        // `limits` lets the UI refuse a too-big file before spending a phone's
        // uplink on it. `imageBytes` is the EFFECTIVE image cap for this host,
        // not the constant: without a clipboard an image is written to disk and
        // gets the file cap (see the clipboard-image route). Reporting the
        // effective number keeps the client's copy of the rule honest without
        // making the client re-derive it.
        // `clipboardImage` has no reader in the UI — it's a diagnostic, quoted
        // in AGENT.md's troubleshooting matrix as the way to tell from a single
        // curl whether this host will paste an image or save it.
        const canClip = clipboardTarget().available;
        return sendJson(res, 200, {
          machine: MACHINE_NAME,
          platform: process.platform,
          home: os.homedir(),
          // What this build can do that an older one cannot; read by callers
          // that must refuse rather than degrade (lib/sessionEnv.js).
          features: ['session-env', 'session-norc', 'session-links'],
          clipboardImage: canClip,
          limits: {
            imageBytes: canClip ? MAX_CLIPBOARD_IMAGE_BYTES : MAX_UPLOAD_FILE_BYTES,
            fileBytes: MAX_UPLOAD_FILE_BYTES,
          },
        });
      }

      // Does a pasted image actually reach an agent on THIS host? Stages a 1x1
      // PNG and reads it back, reporting the two steps separately, because they
      // fail independently and the difference is the whole diagnosis: a write
      // that fails is a missing tool or a missing display, a write that
      // succeeds and does not read back is a clipboard the agent can't see.
      // Answering that on a machine you are not sitting at used to mean
      // guessing. It replaces whatever is on the clipboard, so it is a POST.
      if (req.method === 'POST' && pathname === '/api/clipboard-probe') {
        return sendJson(res, 200, await probeClipboard());
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        return sendJson(res, 200, { machine: MACHINE_NAME, sessions: listSessions(), restorable: listRestorable() });
      }

      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readBody(req);
        const envReq = parseEnvSpec(body);
        if (envReq.error) return sendJson(res, 400, { error: envReq.error });
        const rcReq = parseNoRc(body);
        if (rcReq.error) return sendJson(res, 400, { error: rcReq.error });
        const session = new Session({
          cwd: body.cwd, command: body.command, title: body.title, cols: body.cols, rows: body.rows,
          envSpec: envReq.spec, noRc: rcReq.noRc,
          // What it belongs to (card, run, job, step; lib/sessionLinks.js). Metadata:
          // anything unrecognised is dropped, never a reason to refuse the session.
          links: parseLinks(body.links),
        });
        trackSession(session);
        warnIfClaudeCliStale(session);
        sessions.set(session.id, session);
        archive.upsert(session.archiveEntry());
        // The resolved path, not the typed one — see resolveCwd() for why a
        // drive-less `\repos\x` must not be offered back as a recent.
        if (body.cwd && !session.cwdFallback) recents.add(session.cwd);
        // envApplied: the caller asked for env changes and they are in the PTY's
        // environment — the personal assistant refuses a no-push run without it.
        // rcSkipped: when `noRc` was sent, whether the shell really started
        // without rc files (false for a shell lib/shell.js doesn't know).
        return sendJson(res, 201, {
          ...session.info(),
          ...(envReq.spec ? { envApplied: true } : {}),
          ...(rcReq.given ? { rcSkipped: session.rcSkipped } : {}),
        });
      }

      // Type into a live session without holding a websocket open. The contract
      // lives in lib/sessionInput.js so it can be tested without a PTY.
      const inputMatch = /^\/api\/sessions\/([^/]+)\/input$/.exec(pathname);
      if (req.method === 'POST' && inputMatch) {
        const session = sessions.get(decodeURIComponent(inputMatch[1]!));
        const body = await readBody(req).catch(() => ({}));
        const { status, payload } = applyInput(session, body);
        return sendJson(res, status, payload);
      }

      // The core four of a session (lib/coreFour.ts): context, model, prompt, tools.
      // `?variant=<hash>` returns one captured prompt + tool list in full. A closed
      // session still answers from its saved capture, so Build can read a finished run.
      const cfMatch = /^\/api\/sessions\/([^/]+)\/core-four$/.exec(pathname);
      if (req.method === 'GET' && cfMatch) {
        const id = decodeURIComponent(cfMatch[1]!);
        const variant = url.searchParams.get('variant');
        if (variant) {
          const v = coreFour.variantDetail(id, variant);
          return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: 'no such capture' });
        }
        const session = sessions.get(id);
        const view = session ? await session.coreFourAsync() : null;
        if (view) return sendJson(res, 200, view);
        const capture = coreFour.captureView(id);
        return capture ? sendJson(res, 200, { id, capture, transcript: null, live: false }) : sendJson(res, 404, { error: 'no core-four data for this session' });
      }

      // The four as markdown (ia3-1's /context, /model-stack list, /system-prompt, /tools; lib/coreFourDump.ts):
      // ?part=context|model|system-prompt|tools gives one file as text/markdown, none gives all four as JSON.
      // ?full=1 lifts the per-message cap; ?reveal=0 hides real model names in model.md.
      const dumpMatch = /^\/api\/sessions\/([^/]+)\/core-four\/dump$/.exec(pathname);
      if (req.method === 'GET' && dumpMatch) {
        const session = sessions.get(decodeURIComponent(dumpMatch[1]!));
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        const part = url.searchParams.get('part');
        if (part && !DUMP_PARTS[part]) return sendJson(res, 400, { error: 'part: context, model, system-prompt or tools' });
        const all = await coreFourDump.files(dumpOptions(session, url.searchParams));
        if (!part) return sendJson(res, 200, { files: all });
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(all[DUMP_PARTS[part]!]);
      }
      // The same for an opencode session whose terminal has closed (Build archives a finished run this way):
      // ?opencode=<ses_…>&capture=<termhub session id>&cwd=<dir>; read with `opencode export`.
      if (req.method === 'GET' && pathname === '/api/core-four/dump') {
        const ses = String(url.searchParams.get('opencode') || '');
        const cap = String(url.searchParams.get('capture') || '');
        if (!/^ses_[A-Za-z0-9]{6,64}$/.test(ses) || !/^[A-Za-z0-9_-]{1,64}$/.test(cap)) return sendJson(res, 400, { error: 'opencode=<ses_…> and capture=<termhub session id>' });
        try {
          const all = await coreFourDump.files({ harness: 'opencode', capture: cap, cwd: String(url.searchParams.get('cwd') || ''), agentSessionId: ses, port: null, tier: url.searchParams.get('tier'), full: url.searchParams.get('full') === '1' });
          return sendJson(res, 200, { files: all });
        } catch (e: any) { return sendJson(res, 502, { error: e.message }); }
      }

      // Core four, control (lib/coreFour.ts parseRelaunch/relaunchCommand): restart a
      // claude session with a changed model, effort, permission mode, appended prompt
      // or tool set, resuming the same conversation. The old terminal is closed first
      // (two CLIs must never write one transcript); the new one takes its place in the
      // archive. A Build run's terminal is refused unless `force`: Build tracks it by id,
      // and its settings belong to its profile.
      const relaunchMatch = /^\/api\/sessions\/([^/]+)\/core-four\/relaunch$/.exec(pathname);
      if (req.method === 'POST' && relaunchMatch) {
        const oldId = decodeURIComponent(relaunchMatch[1]!);
        const old = sessions.get(oldId);
        if (!old) return sendJson(res, 404, { error: 'no such session' });
        if (old.kind !== 'claude' || !old.agentSessionId) return sendJson(res, 400, { error: 'only a claude session termhub started can be restarted with new settings' });
        const body = await readBody(req).catch(() => ({}));
        if (/^build-/.test(String(old.links?.external || '')) && body.force !== true) {
          return sendJson(res, 409, { error: 'this is a Build run: change its profile instead (or send force)' });
        }
        const parsed = coreFour.parseRelaunch(body);
        if (parsed.error) return sendJson(res, 400, { error: parsed.error });
        let promptFile = null;
        if (parsed.change.appendPrompt) {
          promptFile = coreFour.writeAppendPrompt(old.agentSessionId, parsed.change.appendPrompt);
          if (!promptFile) return sendJson(res, 500, { error: 'could not write the appended prompt' });
        }
        const command = coreFour.relaunchCommand(old.command, old.agentSessionId, parsed.change, promptFile);
        archive.remove(oldId);
        sessions.delete(oldId);
        await old.kill();
        const session = new Session({
          cwd: old.cwd, command, title: old.title, cols: old.cols, rows: old.rows,
          agentSessionId: old.agentSessionId, envSpec: old.envSpec, links: old.links, noRc: old.noRc,
        });
        trackSession(session);
        sessions.set(session.id, session);
        archive.upsert(session.archiveEntry());
        return sendJson(res, 201, { ...session.info(), replaced: oldId, command });
      }

      // Core four, control of an opencode session (lib/coreFourOpencode.ts): set its steer — model,
      // effort variant, agent, appended prompt, tools on/off — which the plugin applies to every new
      // message (live, no restart; `clear: true` drops it), and/or run the TUI's own `compact` or
      // `variant: "cycle"`. A Build run is refused without `force`.
      const liveMatch = /^\/api\/sessions\/([^/]+)\/core-four\/live$/.exec(pathname);
      if (req.method === 'POST' && liveMatch) {
        const session = sessions.get(decodeURIComponent(liveMatch[1]!));
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        if (session.kind !== 'opencode') return sendJson(res, 400, { error: 'for opencode sessions; a claude session uses core-four/relaunch' });
        const body = await readBody(req).catch(() => ({}));
        if (/^build-/.test(String(session.links?.external || '')) && body.force !== true) return sendJson(res, 409, { error: 'this is a Build run: view only' });
        if (!session.coreFourCapture) return sendJson(res, 409, { error: 'this opencode session was started without the Jarvis plugin; start a new one' });
        const done: string[] = [];
        const { cycle, compact, force, ...steerBody } = body;
        if (Object.keys(steerBody).length) {
          const parsed = coreFourOpencode.parseSteer(steerBody, session.coreFourSteer, coreFourOpencode.loadStack());
          if (parsed.error) return sendJson(res, 400, { error: parsed.error });
          session.coreFourSteer = parsed.steer;
          done.push(Object.keys(parsed.steer).length ? `steer: ${Object.keys(parsed.steer).join(', ')} (from the next message)` : 'steer cleared');
        }
        const port = session._opencodeApi && session._opencodeApi.ready ? session.opencodePort : null;
        if (cycle === true || compact === true) {
          if (!port) return sendJson(res, 409, { error: 'this opencode session has no API yet', done });
          try {
            if (cycle === true) { await coreFourOpencode.tuiCommand(port, 'variant.cycle'); done.push('effort cycled'); }
            if (compact === true) { await coreFourOpencode.tuiCommand(port, 'session.compact'); done.push('compacting'); }
          } catch (e: any) {
            return sendJson(res, 502, { error: e.message, done });
          }
        }
        if (!done.length) return sendJson(res, 400, { error: 'nothing to do: send tier, model, variant, agent, systemPrompt, appendPrompt, maxTokens, tools, clear, cycle or compact' });
        return sendJson(res, 200, { ok: true, done, steer: session.coreFourSteer || {}, view: await session.coreFourAsync() });
      }

      // The model stack (termhub/model-stack.json; lib/coreFourOpencode.ts): tiers with price and
      // context from opencode's registry, and, with ?session=<id> of an opencode session, its agents
      // and every model it can switch to.
      if (req.method === 'GET' && pathname === '/api/model-stack') {
        const sid = url.searchParams.get('session');
        const pick = sid ? sessions.get(sid) : null;
        const ready = (x: any) => x && x.kind === 'opencode' && x._opencodeApi && x._opencodeApi.ready && x.opencodePort;
        const oc = ready(pick) ? pick : [...sessions.values()].find(ready) || null;
        const port = oc ? oc.opencodePort : null;
        const stack = await coreFourOpencode.resolveStack(port);
        if (pick && ready(pick)) {
          const reg = await coreFourOpencode.registry(port).catch(() => new Map());
          stack.models = [...reg.values()].map((m: any) => ({ model: `${m.provider}/${m.id}`, name: m.name, cost_in: m.cost?.input ?? null, cost_out: m.cost?.output ?? null, context: m.limit?.context ?? null, variants: m.variants }));
          stack.agents = await coreFourOpencode.agents(port).catch(() => []);
        }
        stack.registry = port ? 'opencode' : 'none (no opencode session running: opencode tiers show no price)';
        return sendJson(res, 200, stack);
      }

      // Re-open a session archived from a previous run (e.g. before a reboot).
      // Claude sessions resume; shell sessions reopen with their history printed.
      const restoreMatch = /^\/api\/sessions\/([^/]+)\/restore$/.exec(pathname);
      if (req.method === 'POST' && restoreMatch) {
        const oldId = decodeURIComponent(restoreMatch[1]!);
        const entry = archive.get(oldId);
        if (!entry) return sendJson(res, 404, { error: 'no such session to restore' });
        const body = await readBody(req).catch(() => ({}));

        let command = null;
        if (entry.kind === 'claude') command = restoreClaudeCommand(entry.command, entry.agentSessionId);
        else if (entry.kind === 'opencode') command = restoreOpencodeCommand(entry.command, entry.agentSessionId);
        else if (entry.kind === 'cursor') command = restoreCursorCommand(entry.command, entry.agentSessionId);
        const session = new Session({
          cwd: entry.cwd, command, title: entry.title, cols: body.cols, rows: body.rows,
          agentSessionId: (entry.kind === 'claude' || entry.kind === 'opencode' || entry.kind === 'cursor') ? entry.agentSessionId : null,
          envSpec: entry.envSpec || null, // a no-push run comes back without credentials too
          links: parseLinks(entry.links), // ... and still belongs to its card/job/step
          noRc: entry.noRc === true,      // ... and without the rc files that would re-export them
        });
        trackSession(session);
        warnIfClaudeCliStale(session); // restore is exactly where a stale CLI bites
        sessions.set(session.id, session);

        if (entry.kind !== 'claude' && entry.kind !== 'cursor' && Array.isArray(entry.history) && entry.history.length) {
          session.notice(renderHistoryNotice(entry.history));
        }

        archive.remove(oldId);                 // the old dead entry is now superseded
        archive.upsert(session.archiveEntry());
        return sendJson(res, 201, session.info());
      }

      const idMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
      if (req.method === 'DELETE' && idMatch) {
        const id = decodeURIComponent(idMatch[1]!);
        const session = sessions.get(id);
        // Drop it from the archive too: a DELETE means "close it" / "forget it",
        // for both a live session and a restorable one. Idempotent. Before the
        // kill, not after: while the kill waits on ptyd the session is neither
        // live nor gone, and listRestorable would show it as restorable — a
        // close that looked like it had not taken.
        archive.remove(id);
        if (session) { sessions.delete(id); await session.kill(); }
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'PATCH' && idMatch) {
        const id = decodeURIComponent(idMatch[1]!);
        const session = sessions.get(id);
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        const body = await readBody(req);
        if (body.title !== undefined) session.rename(body.title);
        archive.patch(id, { title: session.title });
        // Links learnt after the start (a PR opened later): added, or removed with null.
        if (body.links !== undefined) {
          session.links = mergeLinks(session.links, body.links);
          archive.patch(id, { links: session.links });
        }
        // `paused` opts a session out of idle tracking (lib/idleHub.js reads it
        // through isTracked()) without touching the PTY. Deliberately not
        // persisted to the archive: it's a live-monitoring toggle, meaningless
        // for a session that isn't currently running.
        if (body.paused !== undefined) session.setPaused(body.paused);
        return sendJson(res, 200, session.info());
      }

      // Stage a browser-pasted/dropped image onto THIS machine's OS clipboard, so
      // the Claude session running in this PTY can pick it up via its own
      // clipboard-image paste hotkey (Alt+V on Windows, Ctrl+V on Linux/macOS).
      //
      // On a host with no clipboard to stage it on (headless Linux — see
      // lib/clipboard.js), and equally when the clipboard write fails on a host
      // that looked capable, save the image as a file instead and tell the
      // client so: `kind` decides whether it fires the paste hotkey or types the
      // path. Either way the image reaches the agent; the old behaviour here was
      // to fail with a yellow warning the user could do nothing about.
      const clipboardImageMatch = /^\/api\/sessions\/([^/]+)\/clipboard-image$/.exec(pathname);
      if (req.method === 'POST' && clipboardImageMatch) {
        const id = decodeURIComponent(clipboardImageMatch[1]!);
        const session = sessions.get(id);
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        const rawImageName = safeForNotice(uploadedName(req, '') || 'image');
        // The format decides whether the clipboard is even a candidate (only
        // PNG can be staged where the reader asks for PNG by name — see
        // lib/clipboard.js), so it has to be read from the header here, before
        // the cap is chosen, rather than after the body is in hand.
        const mimeType = (req.headers['content-type'] || 'image/png').split(';')[0]!.trim();
        // Which cap applies depends on where the bytes are actually going. The
        // 15 MB limit exists because a clipboard image has to be inflated onto
        // an OS clipboard; on a host with no clipboard this route writes a file,
        // exactly like /upload-file, so it gets the file cap. Recent iPhones
        // shoot 15-25 MB photos — capping those at 15 MB refused the whiteboard
        // photo on the one kind of host where the constraint doesn't exist.
        const target = clipboardTarget(mimeType);
        const imageCap = target.available ? MAX_CLIPBOARD_IMAGE_BYTES : MAX_UPLOAD_FILE_BYTES;

        const oversize = oversizeError(req, imageCap);
        if (oversize) {
          session.notice(`\x1b[33m[termhub] ${rawImageName} not sent — ${oversize}\x1b[0m`);
          return sendTooLarge(req, res, { error: `image ${oversize}` });
        }
        let buffer;
        try {
          buffer = await readBinaryBody(req, imageCap);
        } catch (e: any) {
          session.notice(`\x1b[33m[termhub] ${rawImageName} not sent — ${safeForNotice(e.message)}\x1b[0m`);
          return sendTooLarge(req, res, { error: `image ${e.message}` });
        }

        // Only worth naming the cause when a host that looked capable failed
        // anyway; "this box has no display" is not news worth a line of terminal.
        //
        // The write exiting 0 is NOT the end of it: read the clipboard back with
        // the agent's own predicate before promising the client a hotkey will
        // find anything. Every remote-machine paste failure so far was a write
        // that reported success onto a clipboard the agent then found empty —
        // the client fired Alt+V and Claude Code answered "No image found in
        // clipboard", or on Linux said nothing at all. A read-back turns that
        // into the file route, which works everywhere.
        let failure = target.available ? null : target.reason || null;
        if (target.available) {
          failure = await stageClipboardImage(buffer, mimeType);
          if (!failure) {
            session.notice('[termhub] image copied to clipboard');
            return sendJson(res, 200, { ok: true, kind: 'clipboard' });
          }
        }
        try {
          const saved = await saveImageAttachment(uploadedName(req, null), mimeType, buffer);
          const why = failure ? `clipboard unusable (${safeForNotice(failure, 200)})` : 'no clipboard on this host';
          session.notice(`[termhub] ${why} — saved image to ${safeForNotice(saved.path, 200)}`);
          return sendJson(res, 200, { ok: true, kind: 'file', path: saved.path, name: saved.name });
        } catch (e: any) {
          const msg = e && e.message ? e.message : String(e);
          session.notice(`\x1b[33m[termhub] couldn't save ${rawImageName}: ${safeForNotice(msg, 200)}\x1b[0m`);
          return sendJson(res, 502, { error: msg });
        }
      }

      // Save a browser-dropped/pasted non-image file (PDF, .md, .txt, …) into
      // this session's own working directory — same idea as clipboard-image
      // above, but for files that have no "paste hotkey" a running agent can
      // pick up. The client inserts the returned path into the terminal input,
      // same as a native OS file drag-drop would.
      const uploadFileMatch = /^\/api\/sessions\/([^/]+)\/upload-file$/.exec(pathname);
      if (req.method === 'POST' && uploadFileMatch) {
        const id = decodeURIComponent(uploadFileMatch[1]!);
        const session = sessions.get(id);
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        const rawName = uploadedName(req, 'upload');
        const shownName = safeForNotice(rawName);   // never print the raw header
        const oversize = oversizeError(req, MAX_UPLOAD_FILE_BYTES);
        if (oversize) {
          session.notice(`\x1b[33m[termhub] ${shownName} not sent — ${oversize}\x1b[0m`);
          return sendTooLarge(req, res, { error: `${shownName} ${oversize}` });
        }
        let buffer;
        try {
          buffer = await readBinaryBody(req, MAX_UPLOAD_FILE_BYTES);
        } catch (e: any) {
          session.notice(`\x1b[33m[termhub] ${shownName} not sent — ${safeForNotice(e.message)}\x1b[0m`);
          return sendTooLarge(req, res, { error: `${shownName} ${e.message}` });
        }
        try {
          const { path: savedPath, name } = await saveUploadedFile(session.cwd, rawName, buffer);
          session.notice(`[termhub] saved ${safeForNotice(name)} to ${safeForNotice(session.cwd, 200)}`);
          return sendJson(res, 200, { ok: true, kind: 'file', path: savedPath, name });
        } catch (e: any) {
          const msg = e && e.message ? e.message : String(e);
          session.notice(`\x1b[33m[termhub] couldn't save ${shownName}: ${safeForNotice(msg, 200)}\x1b[0m`);
          return sendJson(res, 502, { error: msg });
        }
      }

      // ---- voice ------------------------------------------------------------
      // What the browser needs to decide what its voice UI can offer: which
      // engine is speaking (kokoro or piper) and with which of its voices,
      // whether summaries will be model-written or rule-based, and which
      // sessions are currently armed. `tts.status()` is one call on purpose —
      // engine, voice and voice list have to agree with each other.
      if (req.method === 'GET' && pathname === '/api/voice/status') {
        return sendJson(res, 200, {
          tts: tts.status(),
          // null unless TERMHUB_WAKE_WORD overrides it — the client owns the
          // default ("sputnik") along with its list of known mishearings.
          wakeWord: voiceWakeWord(),
          summarizer: { available: summarizer.available() },
          sessions: voice.sessionList().map((s: any) => ({ id: s.id, armed: s.armed })),
        });
      }

      const voiceArmMatch = /^\/api\/sessions\/([^/]+)\/voice$/.exec(pathname);
      if (req.method === 'POST' && voiceArmMatch) {
        const id = decodeURIComponent(voiceArmMatch[1]!);
        const session = sessions.get(id);
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        const body = await readBody(req);
        // Refuse rather than accept-and-do-nothing: only a session whose turns
        // termhub can actually read produces announcements, so arming a shell
        // would light a toggle in the UI that could never fire. See
        // VoiceHub.canArm — claude, or an opencode termhub gave a --port to.
        if (body.armed && !VoiceHub.canArm(session)) {
          return sendJson(res, 400, { error: 'voice announcements need a claude, cursor, or opencode session' });
        }
        const armed = voice.setArmed(id, !!body.armed);
        return sendJson(res, 200, { ok: true, armed });
      }

      // Re-read the current turn on demand ("read that again"). Can take a few
      // seconds when the summary isn't already cached for this turn — that's the
      // summarizer subprocess, and it's awaited off the event loop.
      const voiceSummaryMatch = /^\/api\/sessions\/([^/]+)\/voice\/summary$/.exec(pathname);
      if (req.method === 'GET' && voiceSummaryMatch) {
        const id = decodeURIComponent(voiceSummaryMatch[1]!);
        const session = sessions.get(id);
        if (!session) return sendJson(res, 404, { error: 'no such session' });
        // `?full=1` adds the assistant's verbatim last turn ("termhub, read the
        // last message in full"). Opt-in rather than always present: the
        // reconnect catch-up hits this route once per armed session, and
        // shipping kilobytes of transcript on every one of those to answer a
        // "is anything waiting?" question would be pure waste.
        const result = await voice.summaryFor(session).catch(() => ({ summary: '', turnUuid: null, waiting: false }));
        if (url.searchParams.get('full')) {
          let full = { text: '', truncated: false };
          // Awaited: opencode's turn comes over its HTTP API, not off disk.
          full = await voice.fullTurnFor(session).catch(() => ({ text: '', truncated: false }));
          result.text = full.text;
          result.truncated = full.truncated;
        }
        return sendJson(res, 200, result);
      }

      // Synthesize speech. Returned uncached: these are one-off announcements,
      // and lib/tts.js already keeps its own in-memory LRU for repeats.
      if (req.method === 'POST' && pathname === '/api/tts') {
        const body = await readBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        if (text.length > MAX_TTS_REQUEST_CHARS) return sendJson(res, 400, { error: 'text too long' });
        if (!tts.available()) return sendJson(res, 503, { error: 'no text-to-speech on this machine' });
        try {
          const wav = await tts.synthesize(text, { voice: body.voice });
          res.writeHead(200, {
            'Content-Type': 'audio/wav',
            'Content-Length': wav.length,
            'Cache-Control': 'no-store',
          });
          return res.end(wav);
        } catch (e: any) {
          // Includes the limiter's "too many syntheses queued" rejection — 503
          // with Retry-After is the honest answer to that, not a 500.
          if (e && e.busy) res.setHeader('Retry-After', '2');
          return sendJson(res, 503, { error: String(e && e.message ? e.message : e) });
        }
      }

      // RAM, swap, disk and GPU headroom for the sidebar's resource strip (lib/resources.ts).
      if (req.method === 'GET' && pathname === '/api/resources') {
        return sendJson(res, 200, { machine: MACHINE_NAME, ...(await resources.snapshot()) });
      }

      // ---- idle tracking ------------------------------------------------------
      // Live state + today's totals, in one call: what the sidebar badges and
      // the header counter render from, and what the dashboard opens with.
      if (req.method === 'GET' && pathname === '/api/idle') {
        return sendJson(res, 200, { machine: MACHINE_NAME, ...idle.snapshot() });
      }

      // "A tab is open, visible, and showing this session." Suppresses the PUSH
      // for it and nothing else — the clock keeps running, because thinking in
      // front of a terminal is still time an agent spent waiting. Without this
      // the phone buzzes about the session already filling the screen, which is
      // how a notification channel earns itself ignored.
      if (req.method === 'POST' && pathname === '/api/idle/focus') {
        const body = await readBody(req).catch(() => ({}));
        idle.noteFocus(body.sessionId || null);
        return sendJson(res, 200, { ok: true });
      }

      // Historical rollups for the dashboard. `?day=YYYY-MM-DD` for one day
      // (with its per-session breakdown), otherwise a summary per recorded day.
      if (req.method === 'GET' && pathname === '/api/idle/history') {
        const day = url.searchParams.get('day');
        if (day) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return sendJson(res, 400, { error: 'day must be YYYY-MM-DD' });
          // Today's rollup has to include the stretch currently in progress —
          // it lives in memory until it ends, and a dashboard that showed today
          // as whatever last changed state would read as broken.
          const open = day === idleStore.dayKey(Date.now()) ? idle.openEpisodes() : [];
          const body = { machine: MACHINE_NAME, ...idleStore.rollup(day, open) };
          // `?episodes=1` adds the raw (clipped) episodes so the dashboard can
          // draw the day's timeline. Opt-in because the calendar and the tiles
          // want only the rollup, and a busy day is a few hundred rows.
          if (url.searchParams.get('episodes')) {
            body.episodes = [...idleStore.readDay(day), ...open].sort((a, b) => a.start - b.start);
          }
          return sendJson(res, 200, body);
        }
        return sendJson(res, 200, { machine: MACHINE_NAME, days: idleStore.history() });
      }

      // Reopen a session the dashboard found in the idle log — the "go back to
      // what I was doing on the 3rd" path.
      //
      // This is deliberately NOT /api/sessions/:id/restore. That route reads
      // `sessions.json`, which forgets an entry the moment the session is killed
      // or restored on top of, so it can only ever reach back as far as the
      // current archive — days, not weeks. The idle log keeps the cwd, the
      // command and the agent's conversation id for as long as the log exists,
      // which is what makes an old date actionable rather than decorative.
      //
      // The archive still wins when it has the session: its entry is richer
      // (shell history) and restoring through it keeps the archive consistent.
      if (req.method === 'POST' && pathname === '/api/idle/reopen') {
        const body = await readBody(req).catch(() => ({}));
        const id = body.id;
        if (!id) return sendJson(res, 400, { error: 'id is required' });
        if (sessions.has(id)) return sendJson(res, 200, { ok: true, already: true, ...sessions.get(id).info() });

        const entry = archive.get(id) || idleStore.findSession(id);
        if (!entry) return sendJson(res, 404, { error: 'nothing on record for that session' });

        let command = entry.command || null;
        if (entry.kind === 'claude') command = restoreClaudeCommand(entry.command, entry.agentSessionId);
        else if (entry.kind === 'opencode') command = restoreOpencodeCommand(entry.command, entry.agentSessionId);
        else if (entry.kind === 'cursor') command = restoreCursorCommand(entry.command, entry.agentSessionId);
        else command = null; // a shell reopens as a plain shell in its old cwd

        const session = new Session({
          cwd: entry.cwd, command, title: entry.title, cols: body.cols, rows: body.rows,
          agentSessionId: (entry.kind === 'claude' || entry.kind === 'opencode' || entry.kind === 'cursor') ? entry.agentSessionId : null,
          envSpec: entry.envSpec || null, // a no-push run comes back without credentials too
          links: parseLinks(entry.links), // ... and still belongs to its card/job/step
          noRc: entry.noRc === true,      // ... and without the rc files that would re-export them
        });
        trackSession(session);
        warnIfClaudeCliStale(session);
        sessions.set(session.id, session);
        if (archive.get(id)) archive.remove(id);   // superseded, exactly as /restore does
        archive.upsert(session.archiveEntry());
        // A conversation that can't be resumed (no id was ever recorded) still
        // reopens in the right directory — say so rather than pretending the
        // history came back with it.
        return sendJson(res, 201, { ok: true, resumed: !!entry.agentSessionId, ...session.info() });
      }

      if (req.method === 'GET' && pathname === '/api/recents') {
        return sendJson(res, 200, { recents: recents.list() });
      }

      if (req.method === 'GET' && pathname === '/api/dirs') {
        return sendJson(res, 200, { dirs: suggestDirs(url.searchParams.get('path') || '') });
      }

      return sendJson(res, 404, { error: 'not found' });
    } catch (err: any) {
      return sendJson(res, 400, { error: String(err && err.message ? err.message : err) });
    }
  });

  // ---- WebSockets -----------------------------------------------------------
  // One server for both endpoints: /ws/term/:id streams a single PTY,
  // /ws/voice is a page-wide announcement feed that belongs to no session.
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req: any, socket: any, head: any) => {
    const url = new URL(req.url, 'http://localhost');
    const refused = checkUpgrade(req);
    if (refused) return refuseUpgrade(socket, refused);

    if (url.pathname === '/ws/voice') {
      return wss.handleUpgrade(req, socket, head, (ws: any) => bindVoice(ws, voice));
    }

    const match = /^\/ws\/term\/([^/]+)$/.exec(url.pathname);
    if (!match) return socket.destroy();
    const id = decodeURIComponent(match[1]!);
    const session = sessions.get(id);
    if (!session) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws: any) => bindTerminal(ws, session));
  });

  return server;
}

function bindTerminal(ws: any, session: any) {
  const send = (msg: any) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
  const { id, detach } = session.attach(send);

  ws.on('message', (raw: any) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'input') session.write(msg.data);
    // A resize is a claim on the PTY's size by this client — see Session.resize.
    else if (msg.type === 'resize') session.resize(msg.cols, msg.rows, id);
  });
  ws.on('close', () => detach());
  ws.on('error', () => detach());
}

// The voice feed. Read-mostly: the client gets a `hello` snapshot on connect and
// then `waiting`/`busy`/`armed` events, and only ever sends keepalive pings.
// Arming happens over REST so it survives a dropped socket.
function bindVoice(ws: any, voice: any) {
  const send = (msg: any) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };
  const detach = voice.addClient(send);
  // hello() touches the filesystem (piper/voice discovery) and the session map.
  // This runs on the upgrade path, outside any request handler's try/catch, so
  // a throw here would be an uncaught exception that takes sessiond — and every
  // live terminal — down. A client that misses its snapshot just reconnects.
  try {
    send(voice.hello());
  } catch {
    // leave the socket open; the next waiting/busy event still reaches it
  }

  ws.on('message', (raw: any) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'ping') send({ type: 'pong' });
  });
  ws.on('close', () => detach());
  ws.on('error', () => detach());
}

// Start sessiond on loopback. Always 127.0.0.1 — never honour TERMHUB_BIND here;
// only the front is meant to be reachable.
//
// `claimPid` is opt-in and the pid file is written INSIDE the listen callback:
// the bind is the real "am I the only supervisor?" test, and only a process that
// won it may record itself as the supervisor. `server.js` (dev, both tiers in one
// process) passes claimPid:false — it is not the thing the scripts should find
// and reuse as a persistent sessiond.
function startSessiond({ port = DEFAULT_SESSIOND_PORT, entry = 'sessiond', claimPid = false }: { port?: any; entry?: any; claimPid?: boolean | undefined } = {}) {
  const server = createSessiond({ entry, port });
  build.commit(); // warm the cache off the request path
  learnSelfNamesAndWarn(); // this machine's MagicDNS name (warns if it cannot); , for the Host check (lib/requestGuard.js)
  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[sessiond] 127.0.0.1:${port} is already in use — another sessiond or a `
        + '`node server.js` owns it. Refusing to start a second supervisor.');
      console.error('[sessiond] no pid file was written; the process holding the port keeps it.');
      process.exit(3);
    }
    throw err;
  });
  server.listen(port, '127.0.0.1', () => {
    if (claimPid) {
      claimPidFile('sessiond', port);
      raiseToNormal((m: string) => console.log(`[sessiond] ${m}`));
    }
    console.log(`[sessiond] ${MACHINE_NAME} listening on http://127.0.0.1:${port} `
      + `(pid ${process.pid}, ${build.shortCommit() || 'no commit'})`);
  });
  return server;
}


// Run directly: pre-flight the port, then start and claim the pid file.
//
// The pre-flight exists purely for the error MESSAGE — the EADDRINUSE handler
// above already refuses correctly, but it can't say who is there. A duplicate
// launch is nearly always a stale `node server.js` holding both tiers' ports, and
// naming it is the difference between a two-second fix and an afternoon.
/** `node sessiond.js`: pre-flight the port, then start and claim the pid file (sessiond.js, the entry). */
function run() {
  // Production start: ptyd, the only host (lib/ptyHost.js). A removed setting
  // (TERMHUB_PTYD=0, ptyHost=node-pty) throws. ptyd must answer before we listen.
  try {
    require('./lib/ptyHost.ts').applyToEnv(process.env, (m: any) => console.log(`[sessiond] ${m.replace(/^\[termhub\] /, '')}`));
  } catch (e: any) {
    console.error(`[sessiond] ${e && e.message ? e.message : e}`);
    process.exit(1);
  }
  const port = DEFAULT_SESSIOND_PORT;
  ptydClient.ensure().then(() => probeSessiond(port)).then((live: any) => {
    if (live) {
      const who = live.entry === 'server'
        ? 'a `node server.js` (dev single-process entrypoint)'
        : 'another sessiond';
      console.error(`[sessiond] 127.0.0.1:${port} already serving ${who} `
        + `(pid ${live.pid ?? '?'}, ${live.commit ? live.commit.slice(0, 7) : 'unknown commit'}, `
        + `${live.sessions ?? '?'} session(s)).`);
      console.error('[sessiond] Not starting. Stop that process first — it owns the live PTYs.');
      process.exit(3);
      return;
    }
    startSessiond({ port, claimPid: true });
  }).catch((e: any) => {
    console.error(`[sessiond] ${e && e.message ? e.message : e}`);
    console.error('[sessiond] ptyd is the only PTY host; not starting.');
    process.exit(1);
  });
}

module.exports = { createSessiond, startSessiond, run };

if (require.main === module) run();
