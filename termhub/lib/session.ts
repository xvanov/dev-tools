'use strict';

//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { defaultShell, shellArgs } = require('./shell.ts');
const { resolveTranscript, readLastModel, formatModelName } = require('./claudeModel.ts');
const coreFour = require('./coreFour.ts');
const coreFourOpencode = require('./coreFourOpencode.ts');

/** JSON read or built key by key (lib/types.ts). */
type Json = import('./types.ts').Json;
const cursorModel = require('./cursorModel.ts');
const opencodeModel = require('./opencodeModel.ts');
const opencodeApi = require('./opencodeApi.ts');
const { injectAfterClaudeExe, injectAfterOpencodeExe, injectAfterCursorExe } = require('./restore.ts');
const { ScreenMirror } = require('./screenMirror.ts');
const { OutputCoalescer } = require('./outputCoalescer.ts');
const ptydClient = require('./ptydClient.ts');
const { RemotePty } = ptydClient;

// How often to actually shell out to `opencode export` to refresh a session's
// model (lib/opencodeModel.js's getModel is a ~1.4s subprocess spawn — far too
// slow to call on every 2s sidebar poll). currentModel() serves the cached
// value between refreshes.
const OPENCODE_MODEL_REFRESH_MS = 10000;

// Resolve a requested working directory: expand a leading ~, make it absolute,
// and fall back to the home directory (with an explanatory notice) when it's
// missing or not a directory — so a typo opens a usable shell instead of
// failing the session.
//
// "Absolute" matters more than it looks. On Windows a drive-less path like
// `\repos\dev-tools\` (typed on a phone, then remembered by recents) is a
// perfectly good cwd — the shell and claude both resolve it against the current
// drive — but claude files the transcript under the RESOLVED path
// (`~/.claude/projects/C--repos-dev-tools/`) while projectDirFor() would encode
// the raw one (`-repos-dev-tools-`). Nothing then finds the transcript: no model
// badge, no voice, and the idle tracker loses turn-end detection and falls back
// to PTY silence, so every repaint of an idle claude logged ~12 s of "working".
function resolveCwd(input: any) {
  const home = os.homedir();
  let dir = input && String(input).trim();
  if (!dir) return { cwd: home, notice: null };
  if (dir === '~') dir = home;
  else if (dir.startsWith('~/') || dir.startsWith('~\\')) dir = path.join(home, dir.slice(2));
  dir = path.resolve(dir);
  try {
    if (fs.statSync(dir).isDirectory()) return { cwd: dir, notice: null };
    return { cwd: home, notice: `'${dir}' is not a directory — starting in ${home}` };
  } catch {
    return { cwd: home, notice: `directory '${dir}' not found — starting in ${home}` };
  }
}

// The command's first token — the program actually being run — unquoted so a
// path can be matched against without the wrapping ' or ".
function firstToken(command: any) {
  const s = String(command).trim();
  if (s[0] === '"' || s[0] === "'") {
    const end = s.indexOf(s[0], 1);
    return end === -1 ? s.slice(1) : s.slice(1, end);
  }
  const m = /^\S+/.exec(s);
  return m ? m[0] : '';
}

// Classify a session by its initial command so the archive knows how to restore
// it: a `claude` invocation resumes via `--resume`, an `opencode` one via
// `--session`/`--continue`; anything else is a plain shell we rebuild by
// replaying recorded history. Matched against the first token only — a `claude`
// mentioned later in a compound command (e.g. `git pull && { claude update; }
// && systemctl restart …`, termhub's own updater) is not a claude session, it's
// a shell script that happens to say the word; matching it anywhere in the
// string spliced --resume/--session-id into an unrelated updater command (see
// test/restore.test.js history). Matches the bare command, `<exe>.exe`/`.cmd`,
// or a path ending in it — but not `claude-foo` or `myclaude`.
function isCursorAgentToken(tok: any) {
  if (/(^|[\\/])cursor-agent(\.exe|\.cmd|\.ps1)?$/i.test(tok)) return true;
  if (/(^|[\\/])agent(\.exe|\.cmd|\.ps1)?$/i.test(tok)) {
    if (/cursor-agent/i.test(tok)) return true;
    const base = tok.replace(/^.*[\\/]/, '');
    return /^agent(\.(exe|cmd|ps1))?$/i.test(base);
  }
  return false;
}

function classifyCommand(command: any) {
  if (!command) return 'shell';
  const tok = firstToken(command);
  if (/(^|[\\/])claude(\.exe|\.cmd)?$/i.test(tok)) return 'claude';
  if (/(^|[\\/])opencode(\.exe|\.cmd)?$/i.test(tok)) return 'opencode';
  if (isCursorAgentToken(tok)) return 'cursor';
  return 'shell';
}

// True if the command already pins down its own Claude session identity —
// termhub shouldn't guess a --session-id on top of a --resume/--continue/-c/-r,
// since the resulting conversation id isn't ours to predict.
function hasOwnSessionIdentity(command: any) {
  return /(^|\s)(--session-id|--resume|-r|--continue|-c)(\s|=|$)/.test(command);
}

// Insert `--session-id <uuid>` right after the claude executable token — see
// injectAfterClaudeExe in lib/restore.js, which restore shares for --resume.
function injectSessionId(command: any, uuid: any) {
  return injectAfterClaudeExe(command, `--session-id ${uuid}`);
}

// True when terminal output holds a printable character outside escape sequences.
function hasVisibleText(data: any) {
  const plain = String(data)
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=!]*[ -\/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
  return plain.length > 0;
}

// Strip leftover control bytes from an assembled input line.
function stripControl(s: any) {
  return s.replace(/[\x00-\x1f\x7f]/g, '');
}

// Given `data` with an ESC at index i, return the index of the last byte of the
// escape sequence (so the caller's i++ resumes just after it). Handles CSI
// (ESC [ … final) and SS3 (ESC O x); treats a lone trailing ESC gracefully.
function skipEscape(data: any, i: any) {
  if (i + 1 >= data.length) return i;
  const next = data[i + 1];
  if (next === '[' || next === 'O') {
    let j = i + 2;
    while (j < data.length) {
      const c = data.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) return j; // final byte of a CSI/SS3 sequence
      j++;
    }
    return data.length - 1;
  }
  return i + 1; // ESC + a single char
}

let counter = 0;
function genId() {
  counter += 1;
  return `s${Date.now().toString(36)}${counter.toString(36)}`;
}

class Session {
  declare _opencodeApi: any;
  declare _opencodeModelCache: any;
  declare id: any;
  declare links: any;
  declare noRc: any;
  declare rcSkipped: any;
  declare envSpec: any;
  declare shell: any;
  declare cwd: any;
  declare _cwdNotice: any;
  declare cwdFallback: any;
  declare command: any;
  declare kind: any;
  declare agentSessionId: any;
  declare _discoveryAborted: any;
  declare opencodePort: any;
  declare _opencodeAsk: any;
  declare _opencodeIdleAt: any;
  declare _opencodeBusy: any;
  declare _opencodePortPromise: any;
  declare _modelCache: any;
  declare _cfTally: any;
  declare _ocCore: any;
  declare coreFourSteer: any;
  declare coreFourNote: any;
  declare _ocRefreshing: boolean;
  declare coreFourCapture: boolean;
  declare cols: any;
  declare rows: any;
  declare title: any;
  declare created: any;
  declare lastActivity: any;
  declare lastInputAt: any;
  declare alive: any;
  declare exitCode: any;
  declare voiceArmed: any;
  declare paused: any;
  declare onExit: any;
  declare onInputLine: any;
  declare _inputLine: any;
  declare _screen: any;
  declare _clients: any;
  declare _clientSeq: any;
  declare sizeOwner: any;
  declare pty: any;
  declare _pendingCommand: any;
  declare _cmdFallback: any;
  declare _handleExit: any;
  declare _exited: any;
  declare onIdentity: any;
  declare onAgentIdle: any;
  declare _opencodeRefreshing: any;
  // `adopt` (ptyd mode only): an existing ptyd session to take over after a
  // sessiond restart — `{info, entry}`, ptyd's session info and this session's
  // archive entry (or null). Nothing is spawned and no command is run: the
  // terminal is already there, still running whatever it was running.
  constructor({ cwd, command, title, cols, rows, maxBytes, onExit, onInputLine, agentSessionId, envSpec, noRc, links, adopt }: { cwd?: any; command?: any; title?: any; cols?: any; rows?: any; maxBytes?: any; onExit?: any; onInputLine?: any; agentSessionId?: any; envSpec?: any; noRc?: any; links?: any; adopt?: any } = {}) {
    if (adopt) {
      const { info, entry } = adopt;
      const e = entry || {};
      cwd = info.cwd;
      command = e.command !== undefined ? e.command : info.command;
      title = e.title || info.title; // renames and links are sessiond's: its archive has the latest
      cols = info.cols;
      rows = info.rows;
      agentSessionId = e.agentSessionId || null;
      envSpec = e.envSpec || null;
      noRc = e.noRc === true || info.noRc === true;
      links = entry ? e.links || null : info.links || null;
    }
    this.id = adopt ? adopt.info.id : genId();
    // What this session belongs to (card, run, job, step, …; lib/sessionLinks.js).
    this.links = links || null;
    // Start the shell without rc/profile files (lib/shell.js shellArgs), so they
    // cannot re-export what envSpec removed. rcSkipped says whether it could.
    this.noRc = noRc === true;
    this.rcSkipped = false;
    // Variables set/removed on top of termhub's own environment (lib/sessionEnv.js).
    this.envSpec = envSpec || null;
    this.shell = defaultShell();
    const resolved = resolveCwd(cwd);
    this.cwd = resolved.cwd;
    this._cwdNotice = resolved.notice;
    this.cwdFallback = !!resolved.notice;
    this.command = command && String(command).trim() ? String(command).trim() : null;
    this.kind = classifyCommand(this.command);

    // Track the launched agent's own conversation/session id so we can later
    // read which model it's using (see currentModel()). `agentSessionId` passed
    // in means a restore already knows it; otherwise:
    //  - claude: generate a UUID and splice `--session-id <uuid>` into the
    //    command so Claude writes its transcript to a file we know up front.
    //  - opencode: there's no such flag (its `-s/--session` only continues an
    //    EXISTING session), so instead kick off a best-effort background
    //    discovery that asks opencode's own CLI which session it just created
    //    in this directory (see lib/opencodeModel.js).
    this.agentSessionId = agentSessionId || null;
    this._discoveryAborted = false;
    this._opencodeModelCache = { checkedAt: 0, model: null, modelLabel: null };
    if (adopt) {
      // An adopted command is the final one it was launched with; nothing to splice.
    } else if (this.kind === 'claude' && !this.agentSessionId && !hasOwnSessionIdentity(this.command)) {
      const uuid = crypto.randomUUID();
      this.command = injectSessionId(this.command, uuid);
      this.agentSessionId = uuid;
    } else if (this.kind === 'cursor' && !this.agentSessionId && !hasOwnSessionIdentity(this.command)) {
      try {
        const uuid = cursorModel.createChat(this.command);
        this.agentSessionId = uuid;
        this.command = injectAfterCursorExe(this.command, `--resume ${uuid}`);
        if (!/(^|\s)(--trust|--force|--yolo)(\s|=|$)/.test(this.command)) {
          this.command += ' --trust';
        }
      } catch {
        /* session still starts; transcript may appear later via cwd fallback */
      }
    } else if (this.kind === 'opencode' && !this.agentSessionId) {
      // A command that names its own session (`--session <id>`, which is what
      // restore builds and what a user resuming by hand types) already answers
      // the question the discovery loop below exists to guess at. Reading it is
      // free and exact; not reading it left a restored opencode session with no
      // model badge until the user happened to type something.
      const own = /(^|\s)(?:--session|-s)(?:=|\s+)(\S+)/.exec(this.command || '');
      if (own) {
        this.agentSessionId = own[2];
      } else {
        const spawnedAtMs = Date.now(); // this.created isn't assigned yet at this point in the constructor
        opencodeModel.discoverSessionId(this.cwd, spawnedAtMs, () => this._discoveryAborted)
          .then((id: any) => { if (id && !this._discoveryAborted) this.agentSessionId = id; })
          .catch(() => {});
      }
    }

    // opencode's TUI serves its own HTTP API when given `--port`, and that one
    // flag is what buys parity with Claude Code: which conversation this is,
    // which model, when a turn ends, and — uniquely — what it is asking you.
    // See lib/opencodeApi.js for the comparison table.
    //
    // The subprocess path above (`opencode export` behind a 10s cache, plus a
    // polling loop to discover the session id) stays as the fallback: sessions
    // launched by an older build have no port, and a user who supplied their own
    // `--port` is honoured rather than overridden.
    this.opencodePort = null;
    this._opencodeApi = null;
    this._opencodeAsk = null;         // the question/permission it is blocked on
    this._opencodeIdleAt = 0;         // when its last turn finished
    this._opencodeBusy = false;       // a turn is running right now (session.status busy)
    this._opencodePortPromise = null;
    if (this.kind === 'opencode') {
      const own = /(^|\s)--port(?:=|\s+)(\d{2,5})\b/.exec(this.command || '');
      if (own) {
        this.opencodePort = Number(own[2]);
        this._startOpencodeApi();
      } else {
        this._opencodePortPromise = opencodeApi.freePort().catch(() => null);
      }
    }
    this._modelCache = { file: null, mtimeMs: -1, model: null, modelLabel: null };
    this._cfTally = null;
    this.coreFourSteer = null; // opencode: what the plugin applies to each new message (lib/coreFourOpencode.ts)
    this.coreFourCapture = false;

    this.cols = cols || 80;
    this.rows = rows || 24;
    this.title = title || this.command || baseName(this.shell);
    this.created = adopt ? (adopt.entry && adopt.entry.created) || adopt.info.created : Date.now();
    this.lastActivity = adopt ? adopt.info.lastActivity || Date.now() : Date.now();
    this.lastInputAt = adopt ? adopt.info.lastInputAt || 0 : 0;   // when the human last typed; 0 = never (see write())
    if (adopt && adopt.info.shell) this.shell = adopt.info.shell;
    this.alive = false;
    this.exitCode = null;

    // Spoken announcements are opt-in per session (the sidebar's 🔊 toggle).
    // The flag lives here rather than in lib/voiceHub.js so info() can report it
    // without a lookup, and so it dies with the session — no armed-id set to
    // keep in sync with the session map.
    this.voiceArmed = false;

    // Opt this session out of idle tracking (the sidebar's ⏸ toggle) without
    // touching the PTY at all — a session you know is fine to leave silent (a
    // long-running build, a shell you're deliberately stepping away from)
    // shouldn't buzz your phone or count toward today's idle total. Lives here
    // for the same reason voiceArmed does: info() reports it for free, and it
    // needs no id set to keep in sync. lib/idleHub.js reads it through
    // isTracked() so a paused session's in-flight episode closes out cleanly
    // rather than freezing mid-count.
    this.paused = false;

    // Lifecycle hooks (sessiond wires these to the on-disk archive). Public so
    // they can also be assigned after construction.
    this.onExit = onExit || null;
    this.onInputLine = onInputLine || null;
    this._inputLine = ''; // partial command line being assembled from keystrokes

    // What a newly attached browser is shown — see lib/screenMirror.js.
    this._screen = new ScreenMirror({ cols: this.cols, rows: this.rows, maxBytes });
    // Attached browsers: send function -> { id, ready, queue }. `ready` is false
    // until the client has been sent its snapshot; output arriving before then
    // is queued so it lands after the snapshot, never before or inside it.
    this._clients = new Map();
    this._clientSeq = 0;
    // Which attached client last set the PTY's size. Several browsers can watch
    // one PTY (a laptop and a phone), and a PTY has exactly one size: when each
    // pushed its own, whichever fitted last won, and every other screen showed
    // output drawn for a width it didn't have. Now only a client that *claims*
    // the size (the user touched, typed on or switched to it) sends a resize,
    // and every other client is told the new size so it renders at it.
    this.sizeOwner = null;

    if (adopt) this._adopt(adopt.info);
    else this._spawn();
  }

  // ptyd mode: take over a terminal ptyd already hosts. Its replay seeds the
  // screen mirror (as raw output, at the size ptyd reports).
  _adopt(info: any) {
    this.pty = new RemotePty({ id: this.id });
    this.alive = info.alive !== false;
    this.exitCode = info.exitCode ?? null;
    this.rcSkipped = shellArgs(this.shell, { noRc: this.noRc }).rcSkipped;
    this._wirePty();
  }

  _spawn() {
    // ptyd is the only PTY host. It builds the environment from its own (inherited
    // from the sessiond that started it): TERM, TERMHUB_SESSION_ID (this id, so a
    // script can tell it is inside a terminal a restart would affect), the
    // parent-agent variables stripped, rc variables removed for noRc. It is sent
    // only the caller's changes. There is no in-process fallback.
    if (!ptydClient.enabled()) {
      throw new Error('ptyd is the only PTY host and TERMHUB_PTYD is not 1. '
        + 'node-pty was retired (Exit 5). A production sessiond sets this from lib/ptyHost.js; '
        + 'a test must point TERMHUB_PTYD_PORT at a spare ptyd.');
    }
    const launch = shellArgs(this.shell, { noRc: this.noRc });
    this.rcSkipped = launch.rcSkipped;
    const spec = this.envSpec || {};
    // Core four (lib/coreFour.ts): a claude session's API calls go through sessiond's
    // pass-through proxy so the panel can show the exact prompt and tools. Added at
    // spawn, not stored in envSpec: a restore gets a new id, so it is recomputed. A
    // caller that sets its own ANTHROPIC_BASE_URL keeps it.
    // An opencode session instead loads the Jarvis plugin (opencode/jarvis-core-four.js), which
    // sends the system prompt to the same capture address; the rest comes from opencode's API.
    const cfUrl = this.kind === 'claude' || this.kind === 'opencode' ? coreFour.baseUrlFor(this.id) : null;
    let env = spec.env || {};
    if (this.kind === 'claude' && cfUrl && !env.ANTHROPIC_BASE_URL) env = { ...env, ANTHROPIC_BASE_URL: cfUrl };
    let added: Json = {};
    if (this.kind === 'opencode') {
      added = { ...coreFourOpencode.providerEnv(env), ...coreFourOpencode.pluginEnv(cfUrl, env) };
      env = { ...env, ...added };
      if (!this.coreFourSteer) this._initialSteer(env);
    }
    this.coreFourCapture = !!cfUrl && (env.ANTHROPIC_BASE_URL === cfUrl || env.JARVIS_CF_URL === cfUrl);
    this.pty = new RemotePty({
      id: this.id,
      create: {
        cwd: this.cwd, shell: this.shell, cols: this.cols, rows: this.rows, title: this.title,
        noRc: this.noRc, links: this.links,
        ...(this.envSpec || this.coreFourCapture || Object.keys(added).length ? { env, unsetEnv: spec.unset || [] } : {}),
      },
    });
    this.alive = true;

    // Surface a bad working directory in the terminal itself (buffered so it also
    // shows up in replay on reconnect) rather than failing session creation.
    if (this._cwdNotice) this.notice(`\x1b[33m[termhub] ${this._cwdNotice}\x1b[0m\r\n`);

    this._wirePty();

    // If an initial command was requested (e.g. `claude …`), run it *inside* the
    // shell (not as the PTY process) so the user still has a shell after it exits.
    if (this.command) {
      this._pendingCommand = this.command;
      // Fallback in case the shell emits no startup output before going quiet.
      this._cmdFallback = setTimeout(() => this._maybeRunCommand(), 1500);
    }
  }

  _wirePty() {
    this.pty.onData((data: any) => {
      // Run the initial command once the shell has actually produced its prompt,
      // rather than after a fixed delay — a guessed timeout races the shell's
      // startup (rc files, etc.) and the keystrokes get dropped. On ptyd, ConPTY's
      // opening mode switches (escape sequences only) arrive before the shell
      // exists, so they don't count; ptyd applies the same rule to its own.
      if (!(this.pty && this.pty.remote) || hasVisibleText(data)) this._maybeRunCommand();
      this.lastActivity = Date.now();
      this._buffer(data);
      this._broadcast({ type: 'output', data });
    });

    this.pty.onExit(({ exitCode }: any) => this._handleExit(exitCode));
    this._handleExit = (exitCode: any) => {
      if (this._exited) return;
      this._exited = true;
      this.alive = false;
      this.exitCode = exitCode;
      // The opencode server dies with its TUI, so the SSE reconnect loop would
      // otherwise retry a dead port every few seconds for the life of sessiond.
      this._stopOpencodeApi();
      this._broadcast({ type: 'exit', code: exitCode });
      if (this.onExit) { try { this.onExit(exitCode); } catch { /* hook must not break exit */ } }
    };
  }

  _maybeRunCommand() {
    if (!this._pendingCommand || !this.alive) return;
    const cmd = this._pendingCommand;
    this._pendingCommand = null;
    if (this._cmdFallback) { clearTimeout(this._cmdFallback); this._cmdFallback = null; }
    // An opencode session gets `--port` spliced in so termhub can talk to that
    // exact TUI over its own API (see lib/opencodeApi.js). The port is picked by
    // binding one and letting go, which is async — but the command isn't typed
    // until the shell has drawn a prompt, so the allocation (~1ms) has always
    // finished long before. Await it anyway rather than racing it, and fall
    // through to the un-ported command if it failed: an opencode with no API is
    // the old behaviour, which still works.
    const run = (final: any) => {
      // A short settle lets the prompt finish drawing before we type into it.
      setTimeout(() => { if (this.alive) this.pty.write(final + '\r'); }, 120);
    };
    if (!this._opencodePortPromise) return run(cmd);
    this._opencodePortPromise
      .then((port: any) => {
        if (!port) return run(cmd);
        this.opencodePort = port;
        const final = injectAfterOpencodeExe(cmd, `--port ${port} --hostname 127.0.0.1`);
        this.command = final;              // so the archive restores it the same way
        run(final);
        this._startOpencodeApi();
      })
      .catch(() => run(cmd));
  }

  _buffer(data: any) {
    this._screen.write(data);
  }

  // Fan a message out to every attached client. Output is coalesced per client
  // (lib/outputCoalescer.js); every other type flushes that client's pending
  // output first, so `size` and `exit` never overtake bytes sent before them.
  _broadcast(msg: any) {
    for (const [send, c] of this._clients) {
      if (!c.ready) { c.queue.push(msg); continue; }
      try {
        if (msg.type === 'output') c.out.push(msg.data);
        else c.out.sendOther(msg);
      } catch {
        // a dead client; it will be removed on its own close handler
      }
    }
  }

  // Attach a browser. It is sent the current screen (snapshot at the PTY's
  // current size — see lib/screenMirror.js), then everything live after it.
  // Returns { id, detach }: `id` is how this client's resizes are told apart
  // from everyone else's (see resize()).
  attach(send: any) {
    const safeSend = (msg: any) => { try { send(msg); } catch { /* dead socket; its close handler detaches */ } };
    const c: any = { id: `c${++this._clientSeq}`, ready: false, queue: [], out: new OutputCoalescer(safeSend) };
    this._clients.set(send, c);
    // The snapshot covers every byte written before this call; anything the PTY
    // produces from here on is queued on `c` and flushed right after it.
    this._screen.snapshot(({ data, cols, rows }: any) => {
      if (!this._clients.has(send)) return;
      try {
        send({
          type: 'replay', data, cols, rows,
          you: c.id, owner: this.sizeOwner, screen: this._screen.kind,
        });
        for (const msg of c.queue) send(msg);
        if (!this.alive) send({ type: 'exit', code: this.exitCode });
      } catch { /* socket went away mid-flush; its close handler detaches it */ }
      c.queue = [];
      c.ready = true;
    });
    return {
      id: c.id,
      detach: () => {
        this._clients.delete(send);
        c.out.dispose();
        // The owner leaving (tab closed, phone locked) frees the size; telling
        // the rest lets whichever screen is in front take it straight back.
        if (this.sizeOwner === c.id) {
          this.sizeOwner = null;
          this._broadcast({ type: 'size', cols: this.cols, rows: this.rows, owner: null });
        }
      },
    };
  }

  write(data: any) {
    if (!this.alive) return;
    // When the HUMAN last typed, as distinct from lastActivity (when the PTY
    // last produced output). The idle layer needs both: output tells it whether
    // the agent is working, but only input can tell a session you closed
    // yourself from one that died on you — typing `/exit` makes the terminal
    // chatter exactly like a crash does. See lib/idleState.js shouldAnnounceExit.
    this.lastInputAt = Date.now();
    // Record typed command lines for shell sessions so a post-reboot restore can
    // show what was run. Skipped for `claude` (and other TUI) sessions — those
    // restore via --resume, and their raw keystrokes would just be noise.
    if (this.onInputLine && this.kind === 'shell') this._recordInput(data);
    this.pty.write(data);
  }

  // Reassemble command lines from the raw keystroke stream: printable bytes
  // accumulate, Backspace/Del erase, Ctrl-C abandons the line, and escape
  // sequences (arrows etc.) are skipped. Flushes a line on Enter. This is
  // best-effort: lines recalled with the Up-arrow come back as terminal *output*
  // (not input), so a re-run history entry won't be re-captured — good enough to
  // jog the user's memory when rebuilding state by hand.
  _recordInput(data: any) {
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      const code = data.charCodeAt(i);
      if (ch === '\r' || ch === '\n') {
        const line = stripControl(this._inputLine).trim();
        this._inputLine = '';
        if (line) { try { this.onInputLine(line); } catch { /* hook is best-effort */ } }
      } else if (code === 0x7f || code === 0x08) { // Del / Backspace
        this._inputLine = this._inputLine.slice(0, -1);
      } else if (ch === '\x1b') {
        i = skipEscape(data, i);
      } else if (code === 0x03) { // Ctrl-C abandons the current line
        this._inputLine = '';
      } else if (code >= 0x20) {
        this._inputLine += ch;
      }
    }
  }

  // Print an informational line into the terminal (buffered so it also appears in
  // replay) without sending it to the shell as input.
  notice(text: any) {
    const msg = text.endsWith('\r\n') ? text : text + '\r\n';
    // In ptyd mode the line goes into ptyd's replay too (so it survives a
    // sessiond restart) and comes back here as output, like everything else.
    if (this.pty && this.pty.remote) { this.pty.notice(msg); return; }
    this._buffer(msg);
    this._broadcast({ type: 'output', data: msg });
  }

  // The snapshot persisted to the archive at creation time (history accumulates
  // there afterwards, keyed by id).
  archiveEntry() {
    return {
      id: this.id,
      title: this.title,
      cwd: this.cwd,
      command: this.command,
      shell: this.shell,
      kind: this.kind,
      agentSessionId: this.agentSessionId,
      envSpec: this.envSpec,
      noRc: this.noRc, // a restore must skip rc files too, or they re-export what envSpec removed
      links: this.links, // a restored session still belongs to its card/job/step
      created: this.created,
      endedAt: null,
      history: [],
    };
  }

  // Which model this session is currently using — dispatches per agent kind,
  // since each exposes that very differently (see currentModel()'s two
  // implementations below).
  currentModel() {
    if (this.kind === 'opencode') return this._opencodeModel();
    if (this.kind === 'cursor') return this._cursorModel();
    // claude sessions, and shell sessions that may be running `claude` by hand
    // (the transcript fallback below only fires when one actually is).
    return this._claudeModel();
  }

  // Agent conversation transcript backing this session, or null. The model badge
  // and lib/voiceHub.js must resolve the same file (see claudeModel / cursorModel).
  transcriptFile() {
    if (this.kind === 'cursor') {
      return cursorModel.resolveTranscript(this.cwd, this.agentSessionId, this.created);
    }
    return resolveTranscript(this.cwd, this.agentSessionId, this.created);
  }

  // Read straight from Claude's own transcript file — the CLI doesn't expose
  // this any other way. Cached on the transcript's mtime so an idle session
  // (polled every couple seconds by the sidebar) doesn't re-read/re-parse the
  // file on every call.
  _claudeModel() {
    const file = this.transcriptFile();
    if (!file) return { model: null, modelLabel: null };

    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      return { model: null, modelLabel: null };
    }
    if (file !== this._modelCache.file || mtimeMs !== this._modelCache.mtimeMs) {
      const raw = readLastModel(file);
      this._modelCache = { file, mtimeMs, model: raw, modelLabel: formatModelName(raw) };
    }
    return { model: this._modelCache.model, modelLabel: this._modelCache.modelLabel };
  }

  // The core four (lib/coreFour.ts): the transcript tally (read incrementally, so
  // the 2 s sidebar poll costs only what was appended) and the proxy's capture.
  coreFour(): Json | null {
    if (this.kind === 'opencode') return this._ocCore ? this._ocCore.view : null;
    if (this.kind !== 'claude' && this.kind !== 'shell') return null;
    const file = this.transcriptFile();
    this._cfTally = coreFour.readTally(this._cfTally, file);
    const transcript = file ? coreFour.tallyView(this._cfTally) : null;
    const capture = coreFour.captureView(this.id);
    if (!transcript && !capture) return null;
    return { id: this.id, kind: this.kind, command: this.command, agentSessionId: this.agentSessionId, capturing: this.coreFourCapture, transcript, capture };
  }

  // An opencode session's core four comes from its own API (lib/coreFourOpencode.ts): async, so
  // the route awaits this and the footer reads the last answer (refreshed at most every 5 s).
  /**
   * What the plugin applies from the first message of a new opencode session: a caller's JARVIS_STEER (JSON;
   * Build sends its run's output cap that way), else the model stack's default tier when the command names
   * no model (ia3-1 starts on WORKHORSE (A) the same way). A default tier whose provider has no key is not
   * applied; the panel says why.
   */
  _initialSteer(env: Json) {
    this.coreFourNote = null;
    if (env.JARVIS_STEER) {
      const r = coreFourOpencode.parseSteer((() => { try { return JSON.parse(String(env.JARVIS_STEER)); } catch { return null; } })(), {});
      if (r.steer && Object.keys(r.steer).length) this.coreFourSteer = r.steer;
      else this.coreFourNote = `JARVIS_STEER ignored: ${r.error || 'not a JSON object'}`;
      return;
    }
    const st = coreFourOpencode.defaultSteer(this.command || '');
    if (!st) return;
    if (/^openrouter\//.test(st.model) && !env.OPENROUTER_API_KEY && !process.env.OPENROUTER_API_KEY) {
      this.coreFourNote = `The default tier (${st.tier}) is not available: no OpenRouter key (OPENROUTER_KEY in the repo .env). opencode stays on its own model.`;
      return;
    }
    this.coreFourSteer = st;
  }

  async coreFourAsync(): Promise<Json | null> {
    if (this.kind !== 'opencode') return this.coreFour();
    const port = this._opencodeApi && this._opencodeApi.ready ? this.opencodePort : null;
    let transcript = null;
    let error = null;
    if (port && this.agentSessionId) {
      try { transcript = await coreFourOpencode.view(port, this.agentSessionId); } catch (e) { error = (e as Error).message; }
    }
    const view = {
      id: this.id, kind: this.kind, harness: 'opencode', command: this.command, agentSessionId: this.agentSessionId,
      capturing: this.coreFourCapture, live: !!port, steer: this.coreFourSteer || {}, note: this.coreFourNote || null, transcript, capture: coreFour.captureView(this.id), ...(error ? { error } : {}),
    };
    this._ocCore = { at: Date.now(), view };
    return view;
  }

  // One line's worth for the footer under the terminal: model, context fill, cost, speed.
  coreSummary(): Json | null {
    if (this.kind === 'opencode') {
      if (!this._ocCore || Date.now() - this._ocCore.at > 5000) {
        if (!this._ocRefreshing) {
          this._ocRefreshing = true;
          this.coreFourAsync().catch(() => {}).finally(() => { this._ocRefreshing = false; });
        }
      }
    } else if (this.kind !== 'claude') return null;
    const c = this.coreFour();
    if (!c) return null;
    const t = c.transcript || {};
    const last = c.capture?.last || null;
    return {
      harness: this.kind,
      agent: t.agent || last?.agent || null,
      // opencode: the model that answered (the session record holds the TUI's own pick, which a steer overrides).
      model: (this.kind === 'opencode' ? t.last_model || last?.model : null) || t.model || last?.model || null,
      effort: (this.kind === 'opencode' ? last?.effort : null) || t.variant || last?.effort || null,
      ctxTokens: t.context?.tokens ?? null,
      ctxWindow: t.context?.window ?? null,
      ctxPct: t.context?.pct ?? null,
      costUsd: t.totals?.cost_usd ?? null,
      tps: t.tps ?? c.capture?.tps ?? null,
      tier: (this.coreFourSteer && this.coreFourSteer.tier) || null,
      steered: !!(this.coreFourSteer && Object.keys(this.coreFourSteer).length),
      compactions: (t.compactions || []).length,
      capturing: c.capturing,
    };
  }

  _cursorModel() {
    const file = this.transcriptFile();
    if (!file) return { model: null, modelLabel: null };
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      return { model: null, modelLabel: null };
    }
    if (file !== this._modelCache.file || mtimeMs !== this._modelCache.mtimeMs) {
      const raw = cursorModel.readLastModel(file);
      this._modelCache = { file, mtimeMs, model: raw, modelLabel: cursorModel.formatModelName(raw) };
    }
    return { model: this._modelCache.model, modelLabel: this._modelCache.modelLabel };
  }

  // Attach to this session's own opencode TUI over HTTP. Everything here is
  // best-effort and silent on failure: an opencode that never opened its port
  // (an older build, a port race, a TUI that died) must degrade to the
  // subprocess path, not break the session.
  _startOpencodeApi() {
    if (this._opencodeApi || !this.opencodePort) return;
    const port = this.opencodePort;
    const api = { port, events: null, ready: false, closed: false };
    this._opencodeApi = api;

    // Adopt a session id we were *told* (every session-scoped event carries one)
    // rather than one we inferred. This is the part the old discovery loop could
    // never do: it guessed by directory and timestamp and had no way to know it
    // had guessed wrong.
    const adopt = (id: any) => {
      if (!id || id === this.agentSessionId) return false;
      this.agentSessionId = id;
      this._discoveryAborted = true;     // the guess is superseded; stop guessing
      if (this.onIdentity) { try { this.onIdentity(); } catch {} }
      return true;
    };

    const refreshSession = async (knownId?: any) => {
      if (api.closed) return;
      let s = null;
      if (knownId) s = await opencodeApi.session(port, knownId);
      // Seed only while we still have no id at all: once an event has named the
      // session, guessing from a directory listing can only make it worse.
      if (!s && !this.agentSessionId) {
        s = await opencodeApi.activeSession(port, { cwd: this.cwd, since: this.created });
      } else if (!s && this.agentSessionId) {
        s = await opencodeApi.session(port, this.agentSessionId);
      }
      if (!s || !s.id) return;           // no conversation yet — opencode creates one lazily
      adopt(s.id);
      const id = s.model && s.model.id;
      if (id) {
        this._opencodeModelCache = {
          checkedAt: Date.now(), model: id, modelLabel: opencodeApi.formatModelLabel(id),
        };
      }
    };

    opencodeApi.waitReady(port, 30000, () => api.closed || !this.alive).then((h: any) => {
      if (!h || api.closed) return;
      api.ready = true;
      refreshSession().then(() => {
        // Seed the idle flag from what is already true, rather than waiting for
        // the next `session.idle` event. A session we attach to mid-life — a
        // restore, or a front reconnecting to a long-running TUI — is very often
        // sitting on a finished turn, and without this, arming 🔊 on it would
        // stay silent until the user prompted again. The Claude path gets this
        // for free (its mtime cache starts at -1, so the first poll after arming
        // always reads); here it has to be asked for.
        if (api.closed || this._opencodeIdleAt) return;
        return opencodeApi.lastAssistantTurn(port, this.agentSessionId)
          .then((turn: any) => { if (turn && turn.finished && !api.closed) this._opencodeIdleAt = Date.now(); })
          .catch(() => {});
      }).catch(() => {});
      // The event stream is the whole point: it turns "poll a subprocess every
      // 10s and hope" into "know the moment it happens".
      api.events = opencodeApi.subscribe(port, (ev: any) => {
        const type = ev && ev.type;
        const props = (ev && ev.properties) || {};
        // Any session-scoped event names the conversation this TUI is on, which
        // is worth more than anything we could infer. Seen before the first
        // refresh, this is how a session that existed before we attached (a
        // `--session <id>` restore) gets identified at all.
        if (props.sessionID) adopt(props.sessionID);
        if (type === 'session.created' || type === 'session.updated' || type === 'session.next.model.switched') {
          refreshSession(props.sessionID);
        } else if (type === 'session.idle') {
          // The turn is over and opencode is waiting on you. Claude Code has no
          // equivalent — termhub has to infer it from the transcript's
          // stop_reason, and can't see a question at all.
          this._opencodeIdleAt = Date.now();
          this._opencodeAsk = null;
          this._opencodeBusy = false;
          if (this.onAgentIdle) { try { this.onAgentIdle(); } catch {} }
        } else if (type === 'session.status' && props.status && props.status.type === 'idle') {
          // session.status carries the state, and "idle" is one of them — it
          // must not read as the start of a turn (the idle tracker would bill it).
          this._opencodeBusy = false;
        } else if (type === 'session.status' || type === 'session.next.step.started') {
          this._opencodeIdleAt = 0;
          this._opencodeAsk = null;
          this._opencodeBusy = true;
        } else if (type === 'question.asked' || type === 'question.v2.asked'
                || type === 'permission.asked' || type === 'permission.v2.asked') {
          // What Claude cannot tell us. Read it back off the API rather than
          // trusting the event body, so the question shape lives in one place.
          opencodeApi.pendingAsk(port, this.agentSessionId).then((ask: any) => {
            if (api.closed || !ask) return;
            this._opencodeAsk = ask;
            this._opencodeIdleAt = Date.now();
            if (this.onAgentIdle) { try { this.onAgentIdle(); } catch {} }
          }).catch(() => {});
        } else if (/^(question|permission)\.(v2\.)?(replied|rejected)$/.test(type || '')) {
          this._opencodeAsk = null;
        }
      });
    }).catch(() => {});
  }

  _stopOpencodeApi() {
    const api = this._opencodeApi;
    if (!api) return;
    api.closed = true;
    if (api.events) { try { api.events.close(); } catch {} }
    this._opencodeApi = null;
  }

  // The last finished assistant turn, for the voice layer. Uses the API when
  // this session has one and says so, so the caller can fall back.
  async opencodeTurn() {
    if (!this.opencodePort || !this._opencodeApi || !this._opencodeApi.ready) return null;
    if (!this.agentSessionId) return null;
    const ask = this._opencodeAsk;
    if (ask) {
      // Being asked something outranks the last thing it said: that is the one
      // moment the user actually needs to be told, and unlike Claude we can say
      // what it is.
      const opts = ask.options && ask.options.length ? ` Options: ${ask.options.join(', ')}.` : '';
      return { id: `${this.agentSessionId}:${ask.id}`, waiting: true, text: `${ask.text}.${opts}`, ask: true };
    }
    const turn = await opencodeApi.lastAssistantTurn(this.opencodePort, this.agentSessionId);
    if (!turn || !turn.finished) return null;
    return { id: turn.id, waiting: true, text: turn.text, ask: false };
  }

  // opencode has no local file to tail. With a port we read the model off the
  // live API (instant, and correct the moment the user switches models); without
  // one this falls back to shelling out to `opencode export` (~1.4s, measured),
  // so it always returns whatever's cached and only kicks off a background
  // refresh when the cache goes stale. Never awaits the subprocess inline:
  // info() (which calls this) is called synchronously from sessiond's handlers.
  _opencodeModel() {
    // The API path keeps _opencodeModelCache up to date from the event stream,
    // so there is nothing to poll and nothing to wait for.
    if (this._opencodeApi && this._opencodeApi.ready) {
      const c = this._opencodeModelCache;
      return { model: c.model, modelLabel: c.modelLabel };
    }
    if (!this.agentSessionId) return { model: null, modelLabel: null };
    const cache = this._opencodeModelCache;
    if (!this._opencodeRefreshing && Date.now() - cache.checkedAt > OPENCODE_MODEL_REFRESH_MS) {
      this._opencodeRefreshing = true;
      opencodeModel.getModel(this.cwd, this.agentSessionId)
        .then((info: any) => {
          this._opencodeModelCache = {
            checkedAt: Date.now(),
            model: info ? info.id : null,
            modelLabel: info ? opencodeModel.formatModelLabel(info.id) : null,
          };
        })
        .catch(() => { this._opencodeModelCache = { ...this._opencodeModelCache, checkedAt: Date.now() }; })
        .finally(() => { this._opencodeRefreshing = false; });
    }
    return { model: cache.model, modelLabel: cache.modelLabel };
  }

  // `by` is the attached client claiming the size (attach()'s id), or null for
  // a resize from anywhere else. Every client — including the claimant, which
  // learns its claim landed — is told the size and who owns it, so the others
  // can stop rendering at their own size and render at this one instead.
  resize(cols: any, rows: any, by: any | null = null) {
    cols = Math.max(2, Math.min(1000, Math.floor(Number(cols)) || this.cols));
    rows = Math.max(1, Math.min(500, Math.floor(Number(rows)) || this.rows));
    const changed = cols !== this.cols || rows !== this.rows;
    this.cols = cols;
    this.rows = rows;
    if (by) this.sizeOwner = by;
    // A same-size resize is still a claim (ownership moves), but it must not
    // reach the PTY: on Windows a no-op ConPTY resize can still make a TUI
    // repaint, and there is nothing to repaint for.
    if (changed) {
      this._screen.resize(cols, rows);
      if (this.alive) {
        try {
          this.pty.resize(cols, rows);
        } catch {
          // resize can throw if the pty just exited; ignore
        }
      }
    }
    this._broadcast({ type: 'size', cols, rows, owner: this.sizeOwner });
  }

  rename(title: any) {
    const t = title && String(title).trim();
    if (t) this.title = t;
    return this.title;
  }

  setPaused(paused: any) {
    this.paused = !!paused;
    return this.paused;
  }

  kill() {
    this._screen.dispose();
    this._discoveryAborted = true; // stop an in-flight opencode session-id discovery loop
    this._stopOpencodeApi();       // and its event-stream reconnect loop, which would retry forever
    // ptyd takes the whole tree down itself (taskkill /T on Windows, the process
    // group on Linux) when the session is deleted there.
    // Returns a promise that settles once ptyd has (sessiond's DELETE awaits it,
    // as callers rely on the tree being gone, e.g. to remove the cwd next).
    if (this.pty && this.pty.remote) return this.pty.kill();
    return undefined;
  }
  info() {
    return {
      id: this.id,
      title: this.title,
      links: this.links,
      cwd: this.cwd,
      command: this.command,
      kind: this.kind,
      shell: this.shell,
      cols: this.cols,
      rows: this.rows,
      created: this.created,
      alive: this.alive,
      exitCode: this.exitCode,
      // "busy" = the PTY produced output very recently. A working Claude session
      // (or any active process) streams output continuously; an idle prompt is
      // silent. Good enough to show a "working" dot vs nothing when idle.
      busy: this.alive && (Date.now() - this.lastActivity) < 1500,
      voiceArmed: this.voiceArmed,
      paused: this.paused,
      // Can this session ever produce a spoken announcement? The rule is no
      // longer "is it claude" — an opencode termhub launched with a --port can
      // too, and one from an older build cannot — so it is answered here rather
      // than re-derived in the browser from `kind`, where it would drift.
      canSpeak: this.canSpeak(),
      ...this.currentModel(), // { model, modelLabel } — null/null for a plain shell
      core: this.coreSummary(), // the core-four footer line (lib/coreFour.ts); null unless claude
    };
  }

  // Kept beside info() and mirrored by VoiceHub.canArm, which is the authority
  // the arming endpoint enforces; this is the same question asked cheaply.
  canSpeak() {
    if (this.kind === 'claude' || this.kind === 'cursor') return true;
    if (this.kind === 'opencode') return !!(this.opencodePort || this._opencodePortPromise);
    return false;
  }
}

function baseName(p: any) {
  return String(p).split(/[\\/]/).pop() || p;
}

module.exports = { Session, resolveCwd };
