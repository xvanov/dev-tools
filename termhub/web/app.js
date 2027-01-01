'use strict';

// termhub UI — manages the terminals on THIS machine (one server per machine).

const Term = window.Terminal;
const FitAddonCtor = (window.FitAddon && (window.FitAddon.FitAddon || window.FitAddon)) || null;
const WebglAddonCtor = (window.WebglAddon && (window.WebglAddon.WebglAddon || window.WebglAddon)) || null;

// Background, text and cursor come from the shared design system (theme.css's
// --term-* tokens, plain values so getComputedStyle hands back a colour).
function themeToken(name, fallback) {
  try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; } catch { return fallback; }
}
const TERM_THEME = {
  background: themeToken('--term-bg', '#15171c'), foreground: themeToken('--term-fg', '#d7dae0'), cursor: themeToken('--term-cursor', '#6aa9ff'),
  black: themeToken('--term-bg', '#15171c'), red: '#e06c75', green: '#98c379', yellow: '#e5c07b',
  blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#d7dae0',
  brightBlack: '#5c6370', brightWhite: '#ffffff',
};

// Escape sequences for the on-screen key bar.
const KEY_SEQ = {
  esc: '\x1b', tab: '\t', 'ctrl-c': '\x03',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
};

const state = {
  machine: '',
  platform: '',    // sessiond host's process.platform, from /api/info
  limits: null,    // upload size caps from /api/info: {imageBytes, fileBytes}
  sessions: [],
  restorable: [],  // sessions from a previous run (e.g. before a reboot)
  open: new Map(), // id -> term object
  activeId: null,
  ctrlArmed: false,
  idle: null,      // last /api/idle snapshot: today's totals + live per-session state
  closing: new Set(), // ids closed in the UI whose DELETE the server has not yet confirmed
};

const $ = (sel) => document.querySelector(sel);
const isMobile = () => window.matchMedia('(max-width: 760px), (max-height: 500px) and (pointer: coarse)').matches;

// Write text to the local clipboard, working in BOTH secure and insecure
// contexts. navigator.clipboard only exists over HTTPS/localhost — on a plain
// HTTP origin (e.g. termhub bound to a tailnet IP with no Serve) it's undefined,
// so we fall back to the legacy execCommand('copy') trick via a hidden textarea.
// The fallback needs a fresh user gesture in some browsers; it lands when the
// copy round-trips quickly, which is the common case for OSC 52 from a TUI.
function copyToClipboard(text) {
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).catch(() => execCopyFallback(text));
    return;
  }
  execCopyFallback(text);
}

function execCopyFallback(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    // Keep it out of view and out of the layout, but still selectable.
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    document.execCommand('copy');
    document.body.removeChild(ta);
  } catch {}
}

// Every request this page makes carries `X-Termhub: 1`: termhub refuses a
// state-changing request without it (lib/requestGuard.js), because a page on
// another origin cannot attach a custom header without a CORS preflight that
// termhub never grants. Harmless on reads and on /pa/* (the PA ignores it).
const GUARD_HEADERS = { 'X-Termhub': '1' };
function withGuard(opts = {}) {
  return { ...opts, headers: { ...GUARD_HEADERS, ...(opts.headers || {}) } };
}

async function api(path, opts) {
  const res = await fetch(path, withGuard(opts));
  const text = await res.text();
  const body = text ? JSON.parse(text) : {};
  if (!res.ok) throw Object.assign(new Error(body.error || `HTTP ${res.status}`), { status: res.status });
  return body;
}

// ---- client log: browser failures, kept on the machine ----------------------
// A phone has no console, and "the mic gives weird errors" is not a diagnosis.
// Failures worth knowing about (speech-recognition error codes, mic taps that
// can't work here, uncaught exceptions) go to `POST /api/client-log`, one JSON
// line each, readable with `GET /api/client-log` (lib/clientLog.js). Fire and
// forget: logging must never be the thing that breaks the page, and an old
// front without the route just 404s it. Capped per page load as well as on the
// server, so a loop gone wrong can't flood either side.
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function isStandalone() {
  try {
    return navigator.standalone === true
      || (!!window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  } catch { return false; }
}
let clientLogBudget = 40;
function clientLog(event, fields) {
  if (clientLogBudget <= 0) return;
  clientLogBudget -= 1;
  try {
    const body = JSON.stringify({
      event,
      ...(fields || {}),
      href: location.origin + location.pathname,
      secure: window.isSecureContext !== false,
      standalone: isStandalone(),
      lang: navigator.language || '',
      visibility: document.visibilityState,
    });
    fetch('/api/client-log', withGuard({
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true,
    })).catch(() => {});
  } catch {}
}
window.addEventListener('error', (e) => {
  clientLog('window-error', { message: e && e.message, source: e && e.filename, line: e && e.lineno });
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e && e.reason;
  clientLog('unhandled-rejection', { message: r && (r.message || String(r)), name: r && r.name });
});

// ---- data refresh ---------------------------------------------------------

// A cheap fingerprint of everything the sidebar renders from. The 2s poll
// rebuilt the whole sidebar DOM every tick even when nothing changed —
// steady-state layout/paint churn that competed with the terminal's own redraws
// and showed up as input that "spazzes out" for a moment after a tap. Now we
// only rebuild when this signature actually changes.
function uiSignature() {
  const live = state.sessions
    .map((s) => `${s.id}:${s.alive ? 1 : 0}:${s.title || ''}:${s.links ? JSON.stringify(s.links) : ''}`).join('|');
  const rest = state.restorable
    .map((r) => `${r.id}:${r.kind}:${(r.history || []).length}`).join('|');
  const open = [...state.open.values()].map((t) => `${t.id}:${t.title || ''}`).join(',');
  return `${state.activeId}||${live}||${rest}||${open}`;
}

// Redraw the sidebar right now and keep the poll's change detector in step, so
// the next 2 s tick doesn't immediately redraw it a second time.
function syncSidebar() { renderSessions(); lastUiSig = uiSignature(); }

let lastUiSig = '';
let refreshing = null;
// The tab is named after the MACHINE, not after the app. You run one termhub per
// machine and keep one tab per machine open (that's the whole shape of the
// thing), so a row of tabs all reading "termhub" tells you nothing about the one
// you want — the machine name is the only part that differs. Falls back to
// "termhub" only until /api/sessions has answered, and on the way back down if
// the server ever reports no name at all.
function setPageTitle() {
  const name = state.machine || 'termhub';
  if (document.title !== name) document.title = name;
  // iOS reads this when you tap Add to Home Screen, so keeping it in step means
  // two machines don't land as two icons both labelled "termhub".
  const meta = document.querySelector('meta[name="apple-mobile-web-app-title"]');
  if (meta && meta.content !== name) meta.content = name;
}

function refresh() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const s = await api('/api/sessions');
      state.machine = s.machine || '';
      // A session closed in the UI stays hidden until a list arrives without
      // it: a poll already in flight when X was pressed still carries it, and
      // must not bring the row back.
      const listed = new Set([...(s.sessions || []), ...(s.restorable || [])].map((x) => x.id));
      for (const id of state.closing) if (!listed.has(id)) state.closing.delete(id);
      state.sessions = (s.sessions || []).filter((x) => !state.closing.has(x.id));
      state.restorable = (s.restorable || []).filter((x) => !state.closing.has(x.id));
      // /api/sessions is the authority on which sessions are armed; the `armed`
      // WS event only makes a change instant. Rebuilding here every poll means a
      // missed socket message can't leave the 🔊 toggles lying. Non-Claude
      // sessions are filtered out: they have no transcript, so an armed flag on
      // one can only ever be a lie the sidebar would have to render.
      voice.armed = new Set(state.sessions.filter((x) => x.voiceArmed && x.canSpeak).map((x) => x.id));
      $('#machine-name').textContent = state.machine ? state.machine + ' · ' : '';
      setPageTitle();
      const n = state.sessions.length;
      const live = state.sessions.filter((x) => x.alive).length;
      const r = state.restorable.length;
      $('#status-line').textContent =
        `${n} session${n === 1 ? '' : 's'} (${live} running)` + (r ? ` · ${r} restorable` : '');
    } catch (e) {
      // 401 = the passkey sign-in (shared with the PA) expired, not a dead server:
      // say so and link the sign-in page instead of a misleading "unreachable".
      const line = $('#status-line');
      if (e && e.status === 401) {
        line.innerHTML = 'signed out · <a href="/pa/login">sign in</a>';
      } else {
        line.textContent = 'server unreachable';
      }
    }
    const sig = uiSignature();
    if (sig !== lastUiSig) { lastUiSig = sig; renderSessions(); updateChrome(); renderVoice(); }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// A session's links (GET /api/sessions `links`) as the row's second line. Plan
// and Build are the PA's pages under termhub's /pa/ proxy; nav.js turns a click
// into a switch to that destination and carries the #card-/#job= anchor along.
function sessionLinksHtml(links) {
  if (!links || typeof links !== 'object') return '';
  const enc = encodeURIComponent;
  const parts = [];
  const a = (href, text, title) => `<a href="${escapeHtml(href)}" title="${escapeHtml(title)}">${escapeHtml(text)}</a>`;
  const plain = (text) => `<span>${escapeHtml(text)}</span>`;
  if (links.card) parts.push(a(`/pa/#card-${enc(links.card)}`, `card #${links.card}`, 'Open the card in Plan'));
  if (links.run) parts.push(links.card ? plain(`run #${links.run}`) : plain(`pa run #${links.run}`));
  if (links.job) parts.push(a(`/pa/factory#job=${enc(links.job)}`, `job ${links.job}`, 'Open the job in Build'));
  if (links.step) parts.push(links.job
    ? a(`/pa/factory#job=${enc(links.job)}&step=${enc(links.step)}`, `step ${links.step}`, 'This step in Build')
    : plain(`step ${links.step}`));
  if (links.story) parts.push(plain(`story ${links.story}`));
  if (links.pr && /^https?:\/\//.test(links.pr)) {
    const n = /\/pull\/(\d+)/.exec(links.pr);
    parts.push(`<a href="${escapeHtml(links.pr)}" target="_blank" rel="noopener" title="Open the PR">${escapeHtml(n ? `PR #${n[1]}` : 'PR')}</a>`);
  } else if (links.pr) {
    parts.push(plain(`PR #${links.pr}`));
  }
  return parts.length ? `<span class="s-links">${parts.join('')}</span>` : '';
}

function renderSessions() {
  const list = $('#session-list');
  list.innerHTML = '';
  if (!state.sessions.length && !state.restorable.length) {
    const empty = document.createElement('div');
    empty.className = 'list-empty';
    empty.textContent = 'No sessions yet.';
    list.appendChild(empty);
    return;
  }
  for (const s of state.sessions) {
    const item = document.createElement('div');
    item.className = 'session-item' + (s.alive ? '' : ' dead')
      + (state.open.has(s.id) ? ' open' : '')
      + (s.id === state.activeId ? ' active' : '');
    // Deliberately just the name and two buttons. The row used to carry a busy
    // dot, model line, idle/agent-time clocks and voice/pause toggles; on a
    // narrow sidebar they crowded the title down to an ellipsis, and the name
    // is the one thing you need to pick the right terminal. The title wraps
    // rather than truncates for the same reason. Today's total stays above.
    // The one exception: what the session belongs to (card, job, step, PR), as
    // links under the name — stored ids (lib/sessionLinks.js), not read off the title.
    item.innerHTML =
      `<span class="title">${escapeHtml(s.title || s.id)}${sessionLinksHtml(s.links)}</span>` +
      `<button class="rename" title="Rename session">&#9998;</button>` +
      `<button class="kill" title="Close session">&#10005;</button>`;
    item.dataset.id = s.id;
    paintAgentState(item, s.id);
    for (const a of item.querySelectorAll('.s-links a')) a.addEventListener('click', (ev) => ev.stopPropagation());
    // The whole row opens the terminal — clicking anywhere but the buttons
    // (which stop propagation) counts, so you don't have to hit the text exactly.
    item.onclick = () => { openTerminal(s.id, s.title, s.kind); if (isMobile()) closeDrawer(); };
    item.querySelector('.rename').onclick = (ev) => { ev.stopPropagation(); renameSession(s.id, s.title); };
    item.querySelector('.kill').onclick = (ev) => { ev.stopPropagation(); killSession(s.id); };
    list.appendChild(item);
  }

  if (state.restorable.length) {
    const head = document.createElement('div');
    head.className = 'list-section';
    head.textContent = 'Restorable (after restart)';
    list.appendChild(head);
    for (const r of state.restorable) list.appendChild(renderRestorable(r));
  }
}

// ---- idle tracking (browser side) -----------------------------------------
//
// The server measures and stores it (lib/idleHub.js); the browser's whole job
// here is today's running total above the session list (no per-session
// clocks — those crowded the titles out of the sidebar).
//
// Two things this must NOT do: rebuild the sidebar once a second (the total is
// written in place), and let the phone buzz about the terminal you are looking
// at (see the focus heartbeat below).

// mm:ss under an hour, h mm over it.
function fmtIdle(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
}

// Today's scoreboard. The headline is AGENT TIME: the sum, over every agent
// session, of the time it spent working — so two agents working at once make it
// climb twice as fast, and it stands still while they wait. Idle time is still
// measured (and still pushed to your phone), but it is the secondary number:
// "how much did the agents get done" is the one this bar now answers.
function renderIdleBar() {
  const bar = $('#idle-bar');
  if (!bar) return;
  const d = state.idle;
  if (!d || !d.today) { $('#idle-total').textContent = '—'; return; }
  // Add the live stretch of anything currently waiting: the snapshot is a few
  // seconds old and a total that visibly freezes reads as broken.
  const drift = Date.now() - d.now;
  const grow = (st) => (d.sessions || []).reduce((a, s) => a + (s.state === st ? Math.max(0, drift) : 0), 0);
  const working = d.today.working + grow('working');
  $('#idle-total').textContent = `Agent time today ${fmtIdle(working)}`;
  bar.classList.toggle('alert', (d.waiting || 0) > 0);
  bar.classList.toggle('live', (d.running || 0) > 0);
}

// Which agent sessions need the human. sessiond's idle hub already classifies
// every claude/opencode/cursor session each second (shells are never tracked, so
// they never get a state) and pushes each change as `session-state`. The row's
// `needs-you` class follows it: waiting or limited = the agent is not working.
const agentState = new Map();   // sessionId -> 'working' | 'waiting' | 'limited'
function paintAgentState(el, id) {
  const st = agentState.get(id);
  el.classList.toggle('needs-you', st === 'waiting' || st === 'limited');
}
function setAgentState(id, st) {
  if (!id) return;
  if (st === 'working' || st === 'waiting' || st === 'limited') agentState.set(id, st);
  else agentState.delete(id);
  const el = document.querySelector(`.session-item[data-id="${CSS.escape(id)}"]`);
  if (el) paintAgentState(el, id);
}

async function refreshIdle() {
  try {
    state.idle = await api('/api/idle');
    // The snapshot is the authority; the push only makes a change instant.
    const seen = new Set();
    for (const s of state.idle.sessions || []) { seen.add(s.id); setAgentState(s.id, s.state); }
    for (const id of [...agentState.keys()]) if (!seen.has(id)) setAgentState(id, null);
  } catch {
    // sessiond unreachable — the sidebar's own status line already says so
  }
  renderIdleBar();
}

// "This tab is visible and showing this session." The server suppresses the
// PUSH for it and keeps counting — thinking in front of a terminal is still
// time an agent spent waiting, but a phone that vibrates about the window
// already on your screen is how a notification channel earns itself ignored.
function beatFocus() {
  if (document.visibilityState !== 'visible' || !state.activeId) return;
  fetch('/api/idle/focus', withGuard({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: state.activeId }),
  })).catch(() => {});
}

// The Sessions layer's deep link (nav.js): `/?focus=<id>` is that one session,
// full window, with none of the hub around it (body.focus in styles.css). The
// query survives the hash clean-up below, so a reload stays in focus.
const FOCUS_ID = new URLSearchParams(location.search).get('focus');
if (FOCUS_ID) document.body.classList.add('focus');

// A tapped ntfy notification lands on `/#session=<id>`. Opening that terminal
// IS the point of the notification — landing on the session list instead would
// leave the last, easiest step undone on the smallest screen.
function openDeepLink() {
  const m = /^#session=(.+)$/.exec(location.hash || '');
  const id = m ? decodeURIComponent(m[1]) : FOCUS_ID;
  if (!id) return;
  const s = state.sessions.find((x) => x.id === id);
  if (!s) return;
  openTerminal(s.id, s.title, s.kind);
  if (isMobile()) closeDrawer();
  // Clear it so a later reload doesn't re-open a session you have since left.
  if (m) history.replaceState(null, '', location.pathname + location.search);
}

// A session that survived a reboot only as metadata. Restore re-spawns it:
// Claude sessions with `--resume`, opencode sessions with `--session`/
// `--continue`, shell sessions with their recorded command history printed so
// the user can rebuild state by hand. ✕ forgets it.
const RESTORE_KIND_META = {
  claude: { icon: '◈', label: 'Claude session — resumes' },
  cursor: { icon: '◇', label: 'Cursor agent — resumes' },
  opencode: { icon: '◆', label: 'opencode session — resumes' },
};
function renderRestorable(r) {
  const meta = RESTORE_KIND_META[r.kind] || { icon: '$', label: 'shell session' };
  const isShell = !RESTORE_KIND_META[r.kind];
  const item = document.createElement('div');
  item.className = 'restore-item';
  item.innerHTML =
    `<div class="restore-row">` +
      `<span class="restore-kind ${isShell ? 'shell' : r.kind}" title="${meta.label}">${meta.icon}</span>` +
      `<span class="restore-title">${escapeHtml(r.title || r.id)}</span>` +
      `<button class="restore-go" title="Restore session">&#8635;</button>` +
      `<button class="restore-forget" title="Forget">&#10005;</button>` +
    `</div>` +
    `<div class="restore-sub" title="${escapeHtml(r.cwd || '')}">${escapeHtml(r.cwd || '')}</div>`;

  if (isShell && r.history && r.history.length) {
    const n = r.history.length;
    const label = (open) => `${open ? '▾' : '▸'} ${n} command${n === 1 ? '' : 's'}`;
    const toggle = document.createElement('button');
    toggle.className = 'restore-hist-toggle';
    toggle.textContent = label(false);
    const box = document.createElement('div');
    box.className = 'restore-hist';
    box.hidden = true;
    box.innerHTML = r.history.map((h) => `<code>${escapeHtml(h)}</code>`).join('');
    toggle.onclick = () => { box.hidden = !box.hidden; toggle.textContent = label(!box.hidden); };
    item.appendChild(toggle);
    item.appendChild(box);
  }

  item.querySelector('.restore-go').onclick = () => restoreSession(r.id);
  item.querySelector('.restore-forget').onclick = () => forgetSession(r.id);
  return item;
}

// The top tab strip is gone — the sidebar's session list is now the only way
// to switch terminals (it already showed an "open" indicator per session
// independent of any tab strip, and its ✕ actually kills the session, unlike
// the old tab-close which only detached — a common point of confusion). This
// just keeps the terminal area's empty-state in sync with what's open.
function updateChrome() {
  $('#empty-state').classList.toggle('hidden', state.open.size > 0);
}

// ---- terminal lifecycle ---------------------------------------------------

function openTerminal(id, title, kind) {
  if (state.open.has(id)) { setActive(id); return; }

  const pane = document.createElement('div');
  pane.className = 'term-pane';
  $('#terminals').appendChild(pane);

  const term = new Term({
    // 5000, not 10000: every terminal (and the snapshot sessiond replays into it)
    // pays for its scrollback in memory and in reflow time when the size changes.
    scrollback: 5000,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: baseFontSize(),
    cursorBlink: true,
    theme: TERM_THEME,
  });
  const fit = FitAddonCtor ? new FitAddonCtor() : null;
  if (fit) term.loadAddon(fit);
  term.open(pane);


  // Bridge the remote clipboard to THIS browser's clipboard. Full-screen TUIs
  // (Claude Code, vim, tmux) that run over SSH can't reach your local clipboard
  // directly, so they emit OSC 52 ("set clipboard") escape sequences. xterm.js
  // ignores those by default; we decode the base64 payload and write it to the
  // local clipboard so "copied to clipboard" in a remote Claude session actually
  // lands on the machine where you're viewing termhub. (Selection copy in a
  // mouse-mode TUI still works too: hold Shift while dragging to force a browser
  // selection, then Ctrl/Cmd-C.)
  try {
    term.parser.registerOscHandler(52, (payload) => {
      // payload is "<selection>;<base64|?>" e.g. "c;SGVsbG8=". "?" is a read
      // query, which we can't answer from the browser — let it pass through.
      const semi = payload.indexOf(';');
      const b64 = semi >= 0 ? payload.slice(semi + 1) : payload;
      if (!b64 || b64 === '?') return false;
      try {
        const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
        const text = new TextDecoder().decode(bytes);
        copyToClipboard(text);
      } catch {}
      return true; // handled — don't let the raw sequence hit the screen
    });
  } catch {}

  // Size ownership (see "one PTY, several screens" below): `clientId` is what
  // sessiond calls this socket, `owner` whichever socket last claimed the PTY's
  // size, `isOwner` whether that is us. `wantClaim` is a claim waiting for the
  // socket — opening a terminal is itself a claim.
  const t = {
    id, title, kind, term, fit, pane, ws: null, attempts: 0, closing: false, reconnectTimer: null, ro: null,
    clientId: null, owner: null, isOwner: false, wantClaim: true, replayed: false, legacy: false, webgl: null,
    detached: false, pendingInput: [],
  };
  state.open.set(id, t);
  wireTouchScroll(t);
  wireAttachments(t);

  // Any layout change (rotate, keyboard open/close, font reflow) re-runs
  // refit(): the size owner refits and pushes a resize, a passive screen just
  // rescales what it shows.
  if (window.ResizeObserver) {
    t.ro = new ResizeObserver(() => scheduleFit(t));
    t.ro.observe(pane);
  }

  term.onData((data) => {
    // Apply a pending Ctrl modifier from the on-screen key bar to the next char.
    if (state.ctrlArmed && data.length === 1) {
      const c = data.toLowerCase().charCodeAt(0);
      if (c >= 97 && c <= 122) data = String.fromCharCode(c - 96); // ctrl-a..ctrl-z
      setCtrlArmed(false);
    }
    // xterm also emits its own replies to terminal queries (cursor position,
    // device attributes, background colour) through onData. When another screen
    // owns the size, that screen answers them — a second answer, computed for a
    // size this screen isn't driving, is noise to the app at best.
    if (!t.isOwner && t.owner && !recentGesture()) return;
    sendInput(t, data);
  });
  // Touching a screen is using it: it takes the size. Capture phase, because
  // the touch-scroll handler stops propagation of the touch events.
  pane.addEventListener('pointerdown', () => { if (!t.isOwner) claim(t); }, true);
  // Whether there is newer output below the fold changes on scroll *and* on new
  // output arriving while scrolled up; onScroll covers both, since xterm fires it
  // when the viewport moves relative to the buffer either way.
  term.onScroll(() => updateScrollAffordance(t));

  // Make the pane visible and fit it to the device BEFORE connecting, so the
  // very first thing the terminal knows is its real size.
  setActive(id);
  useGpu(t, true);   // after setActive: a GPU context is only for the terminal in front
  requestAnimationFrame(() => { if (t.fit) { try { t.fit.fit(); } catch {} } connect(t); });
  updateChrome();
  renderSessions();
}

// Debounced refit: coalesces bursts of layout changes (iOS keyboard animations
// fire dozens of resize events) into one refit.
const fitTimers = new WeakMap();
function scheduleFit(t) {
  clearTimeout(fitTimers.get(t));
  fitTimers.set(t, setTimeout(() => refit(t), 80));
}

// ---- one PTY, several screens ------------------------------------------------
// A session is watched from a laptop and a phone, and a PTY has exactly one
// size. This used to be decided by whichever browser fitted last: every refit
// pushed a resize, so opening the phone shrank the PTY to ~54 columns while the
// laptop went on drawing 160, and Claude Code / vim / opencode — which position
// everything absolutely — came out mangled on whichever screen didn't match.
//
// Now one screen OWNS the size: the one you last touched, typed on, focused or
// brought to the foreground (tmux's `window-size latest`). Only the owner sends
// resizes. Every other screen renders at the owner's size — sessiond tells it
// with a `size` message — scaled down if it doesn't fit, with a "Fit here" pill
// that hands ownership over. Nothing is ever drawn for a width it isn't.
//
// Against a sessiond that predates this (it runs until restarted, and holds the
// terminals, so it is only restarted on purpose) there are no `size` messages:
// `legacy` is set, each screen claims on interaction exactly as above, and just
// can't learn that another screen took over until you touch it again.

let lastGestureAt = 0;
const recentGesture = () => now() - lastGestureAt < 1500;
for (const ev of ['pointerdown', 'keydown', 'touchstart']) {
  document.addEventListener(ev, () => { lastGestureAt = now(); }, true);
}

function proposedSize(t) {
  if (!t.fit || !t.pane.offsetWidth) return null;
  let d = null;
  try { d = t.fit.proposeDimensions(); } catch {}
  if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows) || d.cols < 2 || d.rows < 1) return null;
  return { cols: d.cols, rows: d.rows };
}

// Take the PTY's size for this screen. Queued (wantClaim) until the socket has
// replayed and the pane is visible, since there is nothing to measure before.
function claim(t) {
  if (!t || !state.open.has(t.id)) return;
  // Detached (see "hidden terminals stop streaming"): there is no socket to claim
  // on. Remember the claim, and bring the socket back if this screen is in front.
  if (t.detached) { t.wantClaim = true; if (isShown(t)) attachSocket(t); return; }
  if (!t.replayed || !t.ws || t.ws.readyState !== WebSocket.OPEN || !t.pane.offsetWidth) { t.wantClaim = true; return; }
  // Back to the owner's font and renderer BEFORE measuring: cell width differs
  // between them, and measuring the passive one sized the PTY ~10% too narrow.
  clearPassive(t);
  const d = proposedSize(t);
  if (!d) { t.wantClaim = true; return; }
  t.wantClaim = false;
  t.isOwner = true;
  t.owner = t.clientId;
  updateFitPill();
  if (d.cols !== t.term.cols || d.rows !== t.term.rows) { try { t.term.resize(d.cols, d.rows); } catch {} }
  // Sent even when the size is unchanged: a claim moves ownership, and sessiond
  // keeps a same-size claim away from the PTY.
  t.ws.send(JSON.stringify({ type: 'resize', cols: d.cols, rows: d.rows }));
}

// Layout changed. The owner follows its own pane; anyone else rescales.
function refit(t) {
  if (!state.open.has(t.id)) return;
  if (t.wantClaim) { claim(t); return; }
  if (!t.isOwner) { showPassive(t); return; }
  const d = proposedSize(t);
  if (!d || (d.cols === t.term.cols && d.rows === t.term.rows)) return;
  try { t.term.resize(d.cols, d.rows); } catch {}
  if (t.ws && t.ws.readyState === WebSocket.OPEN) t.ws.send(JSON.stringify({ type: 'resize', cols: d.cols, rows: d.rows }));
}

// Render at someone else's size: shrink the FONT until it fits if it's bigger
// than this pane (a phone looking at a laptop-sized session), leave it alone if
// it's smaller. The font, not a CSS transform: a scaled WebGL canvas came out
// blank or unscaled depending on the frame, and a smaller font is crisp text
// that xterm lays out itself.
//
// A passive screen also drops to xterm's DOM renderer. Measured in Chromium: the
// WebGL renderer, told to change font size, kept painting the old glyph size
// into the new canvas (blank in one run, a blurry 3x crop in the next), while
// the DOM renderer got it right every time. A screen you're only glancing at
// doesn't need the GPU's speed; it comes back the moment the screen takes the size.
const MIN_PASSIVE_FONT = 5;

// GPU renderer — far faster redraws on mobile (smoother when Claude repaints on
// scroll). Falls back to the default DOM renderer if WebGL is unavailable/lost.
function useGpu(t, on) {
  // Only the terminal in front gets a context: browsers cap live WebGL contexts
  // (~16) and every one is GPU memory, so a hidden terminal runs on the DOM renderer.
  if (on && !t.webgl && WebglAddonCtor && state.activeId === t.id) {
    try {
      const webgl = new WebglAddonCtor();
      webgl.onContextLoss(() => { try { webgl.dispose(); } catch {} if (t.webgl === webgl) t.webgl = null; });
      t.term.loadAddon(webgl);
      t.webgl = webgl;
    } catch { t.webgl = null; }
  } else if (!on && t.webgl) {
    try { t.webgl.dispose(); } catch {}
    t.webgl = null;
  }
}
function baseFontSize() { return isMobile() ? 12 : 13; }

function showPassive(t) {
  const el = t.term.element;
  if (t.isOwner || !el || !t.pane.offsetWidth) { updateFitPill(); return; }
  t.pane.classList.add('passive');
  useGpu(t, false);
  const screen = el.querySelector('.xterm-screen');
  const fits = () => !screen || (screen.offsetWidth <= el.clientWidth + 1 && screen.offsetHeight <= el.clientHeight + 1);
  let size = baseFontSize();
  if (t.term.options.fontSize !== size) t.term.options.fontSize = size;
  if (!fits() && screen && screen.offsetWidth && screen.offsetHeight) {
    const s = Math.min(el.clientWidth / screen.offsetWidth, el.clientHeight / screen.offsetHeight);
    size = Math.max(MIN_PASSIVE_FONT, Math.floor(size * s * 2) / 2);
    t.term.options.fontSize = size;
    // Glyph metrics don't scale exactly linearly; step down until it fits.
    while (!fits() && size > MIN_PASSIVE_FONT) { size -= 0.5; t.term.options.fontSize = size; }
  }
  updateFitPill();
}

function clearPassive(t) {
  t.pane.classList.remove('passive');
  if (t.term.options.fontSize !== baseFontSize()) t.term.options.fontSize = baseFontSize();
  useGpu(t, true);
  updateFitPill();
}

function updateFitPill() {
  const pill = $('#fit-here');
  if (!pill) return;
  const t = state.open.get(state.activeId);
  const show = !!(t && t.replayed && !t.isOwner && t.owner);
  pill.classList.toggle('hidden', !show);
  if (show) $('#fit-here-size').textContent = `${t.term.cols}×${t.term.rows}`;
}

// The active terminal is in front of the user again (tab shown, window
// focused, phone unlocked): it takes the size.
function claimActive() {
  if (document.visibilityState !== 'visible') return;
  const t = state.open.get(state.activeId);
  if (t && !t.isOwner) claim(t);
}
document.addEventListener('visibilitychange', claimActive);
window.addEventListener('focus', claimActive);

// ---- touch scrolling ------------------------------------------------------
// One finger dragging on a terminal has to mean three different things, and
// which one is decided by what the running program actually emitted — not by
// what it looks like. Measured with test/mobile/probe.js against live sessions:
//
//   | program     | alt screen | mouse tracking | a drag must              |
//   |-------------|------------|----------------|--------------------------|
//   | Claude Code | no         | none (off!)    | scroll xterm's scrollback|
//   | opencode    | yes ?1049h | ?1003h ?1006h  | forward as SGR wheel     |
//   | vim / less  | yes        | usually none   | send arrow keys          |
//   | plain shell | no         | none           | scroll xterm's scrollback|
//
// The surprise is Claude Code: it looks like a full-screen TUI and is not one.
// It stays on the normal buffer and *explicitly disables* mouse tracking, so the
// wheel-forwarding path this file built for full-screen apps was never once
// active in a Claude session. That is how "scrolling is broken in Claude" and
// "scrolling is fine in vim" were both true, and why the fix had to start with
// measuring rather than with the scroll code.
//
// We now own the gesture in all three regimes, including the normal buffer where
// xterm's own touch scrolling used to be left alone. That is deliberate: xterm
// scrolls by letting the browser scroll `.xterm-viewport` (an empty spacer) and
// repainting the canvas from a `scroll` handler. On iOS the spacer is scrolled by
// the *compositor* while the canvas repaints on the *main thread*, so during a
// flick the two run apart and you get a screen that is part new and part stale —
// reported here as "only the bottom half scrolls, the top half stays static".
// Driving term.scrollLines() straight from the touchmove puts the scroll position
// and the repaint in the same frame, so they cannot disagree.

const now = () => (window.performance && performance.now ? performance.now() : Date.now());

function appWantsMouse(t) {
  const m = t.term.modes && t.term.modes.mouseTrackingMode;
  return !!m && m !== 'none';
}

function onAltBuffer(t) {
  const b = t.term.buffer && t.term.buffer.active;
  return !!b && b.type === 'alternate';
}

// Which of the three regimes above applies right now. Re-read per gesture, never
// cached: a session switches regime the moment you open or quit an editor.
function scrollMode(t) {
  if (appWantsMouse(t)) return 'wheel';   // the app asked for the mouse; give it one
  if (onAltBuffer(t)) return 'arrows';    // no scrollback of its own to move
  return 'lines';                          // xterm's scrollback is the thing to move
}

function cellSize(t) {
  const d = t.term._core && t.term._core._renderService && t.term._core._renderService.dimensions;
  const css = d && d.css && d.css.cell;
  return { w: (css && css.width) || 9, h: (css && css.height) || 18 };
}

function touchCell(t, touch) {
  const rect = t.term.element.getBoundingClientRect();
  const { w, h } = cellSize(t);
  const col = Math.max(1, Math.min(t.term.cols, Math.floor((touch.clientX - rect.left) / w) + 1));
  const row = Math.max(1, Math.min(t.term.rows, Math.floor((touch.clientY - rect.top) / h) + 1));
  return { col, row };
}

// SGR mouse encoding (mode 1006), which every modern TUI (incl. Claude Code) uses.
function wheelSeq(notchesUp, col, row) {
  const btn = notchesUp > 0 ? 64 : 65; // 64 = wheel up (older), 65 = wheel down
  let seq = '';
  for (let i = 0; i < Math.min(Math.abs(notchesUp), 8); i++) seq += `\x1b[<${btn};${col};${row}M`;
  return seq;
}

// Arrow keys are what a terminal sends for a wheel on the alternate screen when
// the app hasn't asked for the mouse (xterm's own "alternate scroll" convention),
// and the shape depends on whether the app put the cursor keys in application
// mode — `less` does, and sending the wrong one scrolls nothing.
function arrowSeq(notchesUp, t, count) {
  const app = !!(t.term.modes && t.term.modes.applicationCursorKeys);
  const key = notchesUp > 0 ? 'A' : 'B';
  return (app ? `\x1bO${key}` : `\x1b[${key}`).repeat(Math.min(count, 12));
}

function wireTouchScroll(t) {
  const el = t.pane;
  let tracking = false, scrolling = false, startX = 0, startY = 0, lastY = 0, accum = 0;
  let cell = { col: 1, row: 1 }, vel = 0, lastT = 0, raf = 0, startedAt = 0, mode = 'lines';
  const stopMomentum = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };

  // Convert accumulated drag pixels into whole lines of scroll, in whichever
  // currency this regime deals in. Returns the pixels actually consumed, so the
  // remainder carries into the next move and slow drags don't quantise away.
  function emit(deltaPx) {
    const step = Math.max(8, cellSize(t).h);     // one line of scroll per line of drag
    const notches = Math.trunc(deltaPx / step);
    if (!notches) return 0;
    const n = Math.min(Math.abs(notches), 12);
    if (mode === 'wheel') sendInput(t, wheelSeq(notches, cell.col, cell.row));
    else if (mode === 'arrows') sendInput(t, arrowSeq(notches, t, n));
    // 'lines': finger down (notches > 0) means show older output, i.e. scroll up.
    else { try { t.term.scrollLines(-notches); } catch {} }
    return notches * step;
  }

  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { tracking = false; return; }
    stopMomentum();
    tracking = true; scrolling = false;
    mode = scrollMode(t);
    const tch = e.touches[0];
    startX = tch.clientX; startY = lastY = tch.clientY;
    accum = 0; vel = 0; lastT = now(); startedAt = lastT;
    cell = touchCell(t, tch);
    // Don't let xterm relay this as a mouse-down/move, and don't let the browser
    // scroll .xterm-viewport underneath us — we own the gesture end to end.
    e.stopPropagation();
  }, { capture: true, passive: false });

  el.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const tch = e.touches[0];
    const dy = tch.clientY - lastY;
    const dx = tch.clientX - startX;
    if (!scrolling) {
      // Decide intent on first real movement: mostly-vertical → scroll.
      if (Math.abs(tch.clientY - startY) < 6 && Math.abs(dx) < 6) { e.stopPropagation(); return; }
      if (Math.abs(tch.clientY - startY) <= Math.abs(dx)) { tracking = false; return; }
      scrolling = true;
    }
    e.preventDefault(); e.stopPropagation();
    const tNow = now(); const dt = Math.max(1, tNow - lastT);
    vel = dy / dt; lastT = tNow; lastY = tch.clientY;
    accum += dy;
    accum -= emit(accum);
    updateScrollAffordance(t);
  }, { capture: true, passive: false });

  function end(e) {
    if (!tracking) return;
    const wasTap = !scrolling && (now() - startedAt) < 250;
    tracking = false;
    if (wasTap) {
      // A tap on the terminal is the user asking to interact with it, and that
      // has to include summoning the on-screen keyboard. We stopPropagation()'d
      // the touchstart and preventDefault()'d any move, which between them stop
      // iOS ever synthesising the click xterm's hidden textarea would have been
      // focused by — so the keyboard came up on the browser's own tap handling
      // and was taken away again the moment our handlers ran. Focus explicitly.
      if (mode === 'wheel') sendInput(t, `\x1b[<0;${cell.col};${cell.row}M\x1b[<0;${cell.col};${cell.row}m`);
      focusTerminal(t);
      return;
    }
    if (!scrolling) return;
    // Flick momentum: keep scrolling, decaying, until it dies.
    let v = vel; let acc = 0;
    const step = () => {
      if (Math.abs(v) < 0.015) { raf = 0; updateScrollAffordance(t); return; }
      acc += v * 16;                 // px advanced this ~frame
      acc -= emit(acc);
      v *= 0.95;
      raf = requestAnimationFrame(step);
    };
    if (Math.abs(v) > 0.05) step(); else updateScrollAffordance(t);
  }
  el.addEventListener('touchend', end, { capture: true, passive: false });
  el.addEventListener('touchcancel', () => { tracking = false; stopMomentum(); }, { capture: true });

  t._stopMomentum = stopMomentum;
}

// Focusing xterm summons the on-screen keyboard, and on iOS that resizes the
// visual viewport, which refits the terminal, which can land while the tap is
// still being processed. Do it on the next frame so the focus isn't undone by
// our own relayout, and pin the view to the bottom so what you're about to type
// into is actually on screen — "the input bar is hidden below and I can't scroll
// to it" is this, not a scrolling bug.
function focusTerminal(t) {
  requestAnimationFrame(() => {
    try { t.term.focus(); } catch {}
    if (!onAltBuffer(t)) { try { t.term.scrollToBottom(); } catch {} }
    updateScrollAffordance(t);
  });
}

// ---- "jump to bottom" ------------------------------------------------------
// Scrolled-up-and-can't-get-back is its own reported bug ("I can't get to the
// very bottom of the session"), and on a phone the answer cannot be "flick
// repeatedly and hope". One tap, shown only when there is somewhere to go.
function updateScrollAffordance(t) {
  const btn = $('#scroll-bottom');
  if (!btn) return;
  const active = t && t.id === state.activeId;
  let show = false;
  if (active && !onAltBuffer(t)) {
    const b = t.term.buffer.active;
    show = b.viewportY < b.baseY;     // there is newer output below the fold
  }
  btn.classList.toggle('hidden', !show);
}

function jumpToBottom() {
  const t = state.open.get(state.activeId);
  if (!t) return;
  if (t._stopMomentum) { try { t._stopMomentum(); } catch {} }
  try { t.term.scrollToBottom(); } catch {}
  updateScrollAffordance(t);
}

function sendInput(t, data) {
  // A detached terminal has no socket: bring it back and send once it is open.
  // The same for one whose socket is still connecting — voice sends the text and
  // the Enter as two writes, 200 ms apart, and the second must not be dropped.
  if (t.detached || (t.ws && t.ws.readyState === WebSocket.CONNECTING)) {
    if (t.pendingInput.length < 200) t.pendingInput.push(data);
    if (t.detached) attachSocket(t);
    return;
  }
  // Typing on a screen is using it — the key bar, Paste and 🎤 all land here.
  if (!t.isOwner && recentGesture()) claim(t);
  if (t.ws && t.ws.readyState === WebSocket.OPEN) t.ws.send(JSON.stringify({ type: 'input', data }));
}

// ---- hidden terminals stop streaming ----------------------------------------------
// Every open terminal used to keep a WebSocket and parse all of its output, shown
// or not; with five or six agents running that is thousands of messages a second
// of main-thread work for screens nobody is looking at. A terminal that is not in
// front (not the active one, or the page itself hidden) is detached after
// TermVisibility.HIDDEN_DETACH_MS (15 s, so a quick tab flip stays live): its
// socket closes and sessiond stops sending to it. Showing it again reconnects,
// and the `replay` snapshot repaints it — the same path as a first open or a
// dropped-socket reconnect. The sidebar's working/waiting dots and the idle total
// never came from this socket (they are /api/sessions + /api/idle polls and the
// /ws/voice feed), so detaching changes nothing there.
//
// A detached socket also gives up the size: sessiond frees the owner and tells the
// other screens, exactly as when a tab is closed. Coming back claims it again.
const hideSched = TermVisibility.createScheduler({
  onDetach: (id) => { const t = state.open.get(id); if (t && !isShown(t)) detachSocket(t); },
});

function isShown(t) {
  return TermVisibility.isVisible(t.id, state.activeId, document.visibilityState === 'visible');
}

// Re-evaluate every terminal: attach what is in front, start the clock on the rest.
function syncVisibility() {
  for (const t of state.open.values()) {
    if (isShown(t)) {
      hideSched.cancel(t.id);
      if (t.detached) attachSocket(t);
    } else if (!t.detached) {
      hideSched.update(t.id, false);
    } else {
      hideSched.cancel(t.id);
    }
  }
}
document.addEventListener('visibilitychange', syncVisibility);

function detachSocket(t) {
  if (!state.open.has(t.id) || t.detached || t.closing) return;
  t.detached = true;
  hideSched.cancel(t.id);
  clearTimeout(t.reconnectTimer);
  t.reconnectTimer = null;
  const ws = t.ws;
  t.ws = null;
  t.replayed = false; t.isOwner = false; t.owner = null; t.clientId = null;
  useGpu(t, false);
  try { ws && ws.close(1000); } catch {}
  updateFitPill();
}

function attachSocket(t) {
  if (!state.open.has(t.id) || !t.detached || t.closing) return;
  t.detached = false;
  t.attempts = 0;
  if (isShown(t)) t.wantClaim = true;   // in front: take the size once the snapshot lands
  connect(t);
  syncVisibility();                      // attached for voice/input while hidden: schedule the next detach
}

function connect(t) {
  if (t.detached || t.closing) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/term/${encodeURIComponent(t.id)}`);
  t.ws = ws;
  ws.onopen = () => {
    if (t.ws !== ws) return;
    t.attempts = 0;
    for (const data of t.pendingInput.splice(0)) ws.send(JSON.stringify({ type: 'input', data }));
  };
  ws.onmessage = (ev) => {
    if (t.ws !== ws) return;   // a socket detached or replaced since: ignore its tail
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'replay') {
      // Render the snapshot at the PTY's current size — sessiond serializes it
      // for exactly that size (lib/screenMirror.js). Then either take the size
      // (this screen was opened or used just now, or nobody holds it and we're
      // in front) or keep rendering at the owner's size.
      if (msg.cols && msg.rows) { try { t.term.resize(msg.cols, msg.rows); } catch {} }
      t.replayed = false;
      t.clientId = msg.you || null;
      t.legacy = !msg.you;
      t.owner = msg.owner || null;
      t.isOwner = false;
      // The reset rides in the write stream (ESC c) rather than being a separate
      // term.reset() call: a reattach then goes stale-screen -> new screen in one
      // parse, with no blank frame between them.
      t.term.write('\x1bc' + msg.data, () => {
        t.replayed = true;
        const inFront = document.visibilityState === 'visible' && state.activeId === t.id;
        if (t.wantClaim || (inFront && (t.legacy || !t.owner))) requestAnimationFrame(() => claim(t));
        else requestAnimationFrame(() => showPassive(t));
      });
    }
    else if (msg.type === 'size') {
      // Someone claimed the size — possibly us, confirming. Anyone else: render
      // at their size. Nobody (the owner went away): whoever is in front takes it.
      t.owner = msg.owner || null;
      t.isOwner = !!t.clientId && t.owner === t.clientId;
      if (t.isOwner) { clearPassive(t); return; }
      if (msg.cols !== t.term.cols || msg.rows !== t.term.rows) { try { t.term.resize(msg.cols, msg.rows); } catch {} }
      if (!t.owner && document.visibilityState === 'visible' && state.activeId === t.id) requestAnimationFrame(() => claim(t));
      else requestAnimationFrame(() => showPassive(t));
    }
    else if (msg.type === 'output') {
      if (TermPerf.on) {
        const t0 = performance.now();
        TermPerf.recv(t.id, msg.data.length);
        t.term.write(msg.data, () => TermPerf.wrote(t.id, performance.now() - t0));
      } else t.term.write(msg.data);
    }
    else if (msg.type === 'exit') t.term.write(`\r\n\x1b[90m[process exited${msg.code != null ? ' (' + msg.code + ')' : ''}]\x1b[0m\r\n`);
  };
  ws.onclose = () => {
    if (t.closing || t.ws !== ws || t.detached) return;
    t.attempts += 1;
    if (t.attempts > 10) { t.term.write('\r\n\x1b[31m[disconnected — session no longer available]\x1b[0m\r\n'); return; }
    t.reconnectTimer = setTimeout(() => { if (!t.detached && !t.closing && t.ws === ws) connect(t); }, Math.min(5000, 400 * t.attempts));
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ---- toasts ----------------------------------------------------------------
// Short-lived status strip for things the terminal can't tell you about: an
// upload that's still going, one that failed. It has to live in the DOM rather
// than be written into the terminal, because a full-screen TUI (Claude Code,
// vim) repaints the whole screen and would wipe the line within a frame.

// Picking 20 files should not paper the terminal over with 20 notices, least of
// all on a phone — keep the newest few and let the older ones go. A dropped
// toast's handle still works, it just updates an element nobody can see.
const MAX_TOASTS = 4;

// `link` ({href, label}) adds one tappable link under the text — the HTTPS
// address on a plain-HTTP page, where copying a URL off a toast is no answer.
function toast(text, kind, link) {
  const box = $('#toasts');
  while (box.children.length >= MAX_TOASTS) box.firstChild.remove();
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = text;
  if (link && link.href) {
    const a = document.createElement('a');
    a.href = link.href;
    a.textContent = link.label || link.href;
    a.className = 'toast-link';
    el.appendChild(document.createElement('br'));
    el.appendChild(a);
  }
  // Tap to dismiss — an error can be several lines long, and the user needs a
  // way to get it off the screen once they've read it.
  el.addEventListener('click', () => el.remove());
  box.appendChild(el);
  let timer = null;
  const handle = {
    set(next, nextKind) {
      el.textContent = next;
      el.className = 'toast' + (nextKind ? ' ' + nextKind : '');
      return handle;
    },
    close(afterMs) {
      clearTimeout(timer);
      if (afterMs) timer = setTimeout(() => el.remove(), afterMs);
      else el.remove();
    },
  };
  return handle;
}

// ---- file paste / drop / attach (images + generic attachments) --------------
// A screenshot (or any other file) copied on THIS (browser) machine can't reach
// a remote terminal the way pasted text can — there's no character stream to
// carry file bytes. Both paths below upload the file to sessiond so it lands
// on the REMOTE host, then get it in front of the running agent:
//  - images: staged onto the remote's own OS clipboard, then we fire whichever
//    hotkey the running agent listens for to pick up a clipboard image, so it
//    attaches exactly as a local paste would. Claude Code uses Alt+V on native
//    Windows (Ctrl+V is reserved there for normal text paste) and Ctrl+V
//    elsewhere; opencode uses Ctrl+V on every OS (confirmed against a real
//    install — no platform split). On a host with no clipboard at all (a
//    headless Linux box has no display for one to live on) sessiond saves the
//    image as a file instead and says so in its reply — then we take the path
//    route below, which both agents understand just as well.
//  - everything else (PDF, .md, .txt, …): saved into the session's own working
//    directory, then its path is typed into the terminal input — same as what
//    a native OS drag-and-drop of a file onto a terminal does — so the running
//    shell or agent can pick it up by reference.
//
// Three ways in, one path through: the 📎 key, a paste, and a drop all end up
// in sendAttachment().
const IMAGE_TYPE_RE = /^image\//;
const BROWSER_PLACEHOLDER_IMAGE_RE = /^image\.(png|jpe?g|gif|webp|bmp)$/i;

function pasteImageSeq(t) {
  if (t && t.kind === 'opencode') return '\x16';
  return state.platform === 'win32' ? '\x1bv' : '\x16';
}

function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// A clipboard image has no filename of its own — every browser calls it
// "image.png" — so stamp it with the time instead, which is what the user will
// have to recognise it by later. Real files (dropped, or picked with 📎) keep
// their own name.
function namedForUpload(file) {
  if (!IMAGE_TYPE_RE.test(file.type)) return file;
  if (file.name && !BROWSER_PLACEHOLDER_IMAGE_RE.test(file.name)) return file;
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // Local time, matching the name sessiond falls back to (lib/uploads.js) — a
  // UTC stamp on a file the user has to find later is just a puzzle.
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  try { return new File([file], `pasted-image-${stamp}.${ext}`, { type: file.type }); }
  catch { return file; }   // very old Safari: no File constructor — let the server name it
}

function filesFromClipboard(cd) {
  if (!cd) return [];
  const out = [];
  for (const item of cd.items || []) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) out.push(file);
  }
  // Some browsers populate only clipboardData.files (and Safari populates both,
  // hence the de-dupe by name+size).
  for (const file of cd.files || []) {
    if (!out.some((f) => f.name === file.name && f.size === file.size)) out.push(file);
  }
  return out;
}

function filesFromDrop(dt) {
  if (!dt || !dt.files) return [];
  return Array.from(dt.files);
}

// fetch() cannot report upload progress, and a phone pushing a 5 MB photo over
// cellular takes long enough that silence reads as "nothing happened" — XHR is
// the only browser API that says how many bytes have gone out.
function uploadWithProgress(url, headers, file, onProgress) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    for (const [k, v] of Object.entries({ ...GUARD_HEADERS, ...headers })) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch {}
      resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, body });
    };
    xhr.onerror = () => resolve({ ok: false, status: 0, body: null });
    xhr.onabort = () => resolve({ ok: false, status: 0, body: null });
    xhr.send(file);
  });
}

// Put a path into the terminal input line (without pressing Enter) so the user
// can finish the prompt around it — as a native OS file drag-drop does, which is
// a *paste*, not typing. Claude Code recognises a pasted image path and turns it
// into an attachment (`[Image #1]`); typed one key at a time the same path stayed
// as long plain text, wrapped over lines, and typing after it redrew garbled.
function insertPath(t, p) {
  const needsQuoting = /\s/.test(p);
  pasteInto(t, needsQuoting ? `"${p}" ` : `${p} `);
}

function errorText(res, fallback) {
  if (res.body && res.body.error) return res.body.error;
  if (!res.status) return 'upload failed — connection lost';
  return `${fallback} (HTTP ${res.status})`;
}

async function sendImage(t, file, note) {
  const res = await uploadWithProgress(
    `/api/sessions/${encodeURIComponent(t.id)}/clipboard-image`,
    { 'Content-Type': file.type || 'image/png', 'X-File-Name': encodeURIComponent(file.name || '') },
    file,
    (frac) => note.set(`${file.name} — ${Math.round(frac * 100)}%`),
  );
  if (!res.ok) { note.set(errorText(res, 'image upload failed'), 'err').close(6000); return; }
  if (!stillOpen(t, note)) return;
  // sessiond decides what actually happened to the image: staged on the host's
  // clipboard (fire the agent's paste hotkey) or written to a file (type its
  // path). Either way it prints its own notice into the terminal.
  if (res.body && res.body.kind === 'file' && res.body.path) {
    insertPath(t, res.body.path);
    note.set(`saved ${res.body.name} — path inserted`, 'ok').close(4000);
  } else {
    sendInput(t, pasteImageSeq(t));
    note.set('image pasted', 'ok').close(2500);
  }
  t.term.focus();
}

// Upload a non-image file to sessiond, which drops it into the session's cwd
// on the REMOTE machine, then type its path in.
async function sendFile(t, file, note) {
  const res = await uploadWithProgress(
    `/api/sessions/${encodeURIComponent(t.id)}/upload-file`,
    {
      'Content-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || 'upload'),
    },
    file,
    (frac) => note.set(`${file.name} — ${Math.round(frac * 100)}%`),
  );
  if (!res.ok) { note.set(errorText(res, 'upload failed'), 'err').close(6000); return; }
  if (!stillOpen(t, note)) return;
  if (res.body && res.body.path) {
    insertPath(t, res.body.path);
    note.set(`saved ${res.body.name} — path inserted`, 'ok').close(4000);
  } else {
    note.close(0);
  }
  t.term.focus();
}

// An upload can outlive the terminal it was for — a multi-megabyte photo on a
// phone takes long enough for the user to kill the session first. The socket is
// gone by then, so the path insertion silently goes nowhere while the toast
// still claims "path inserted"; say what actually happened instead. (Calling
// focus() on the disposed xterm turns out not to throw with the vendored
// build — measured — but there is no reason to keep poking at it either.)
function stillOpen(t, note) {
  if (state.open.has(t.id)) return true;
  note.set('terminal closed — upload discarded', 'err').close(5000);
  return false;
}

function sendAttachment(t, file) {
  const isImage = IMAGE_TYPE_RE.test(file.type);
  // Refuse an over-cap file here rather than after a long upload the server was
  // always going to reject. The caps come from /api/info, which reports the cap
  // that actually applies to THIS host — an image goes by the file cap where
  // there's no clipboard to squeeze it through. If we never got them, let the
  // server be the judge.
  //
  // `imageBytes` is the PNG answer. Away from Windows the clipboard only carries
  // PNG (the agent reads `image/png` by name — see lib/clipboard.js), so a JPEG
  // is written to disk there and takes the file cap, exactly as it would on a
  // host with no clipboard at all.
  const clippable = isImage
    && (state.platform === 'win32' || file.type.toLowerCase() === 'image/png');
  const cap = state.limits && (clippable ? state.limits.imageBytes : state.limits.fileBytes);
  if (cap && file.size > cap) {
    toast(`${file.name || 'file'} is ${humanBytes(file.size)} — over the ${humanBytes(cap)} limit`, 'err').close(8000);
    return;
  }
  const named = namedForUpload(file);
  const note = toast(`${named.name} — uploading…`);
  // Nothing awaits these, so an unexpected throw would otherwise surface as an
  // unhandled rejection and the toast would hang on "uploading…" forever.
  const done = isImage ? sendImage(t, named, note) : sendFile(t, named, note);
  done.catch((e) => note.set(`upload failed: ${e && e.message ? e.message : e}`, 'err').close(6000));
}

// Capture in the CAPTURE phase so this runs before xterm's own paste listener
// on its hidden textarea — for a file we fully take over the event; for plain
// text (the common case) we do nothing and let xterm's native handling proceed.
function wireAttachments(t) {
  t.pane.addEventListener('paste', (e) => {
    // Text wins. A rich-text paste (from a doc, a chat client, a web page)
    // routinely carries an inline image alongside the words, and since we
    // preventDefault() the moment we decide to take a file, treating that as an
    // attachment would upload the decoration and silently swallow the text the
    // user actually meant to paste. If there's text, let xterm have the event.
    let text = '';
    try { text = (e.clipboardData && e.clipboardData.getData('text/plain')) || ''; } catch {}
    if (text) return;

    const files = filesFromClipboard(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    for (const file of files) sendAttachment(t, file);
  }, true);

  t.pane.addEventListener('dragover', (e) => { e.preventDefault(); });
  t.pane.addEventListener('drop', (e) => {
    const files = filesFromDrop(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    for (const file of files) sendAttachment(t, file);
  });
}

// The 📎 key. Pasting a file is unreliable on desktop and impossible on a phone,
// so this is the sanctioned way in: a plain file picker, no `accept` filter (see
// index.html), routed through exactly the same code as a drop.
function openFilePicker() {
  if (!state.open.get(state.activeId)) {
    toast('Open a terminal first', 'err').close(3000);
    return;
  }
  $('#file-input').click();
}

function onFilesPicked(input) {
  const t = state.open.get(state.activeId);
  const files = Array.from(input.files || []);
  input.value = '';   // so picking the same file twice in a row fires again
  if (!t) return;
  for (const file of files) sendAttachment(t, file);
}

function setActive(id) {
  state.activeId = id;
  for (const [key, t] of state.open) {
    t.pane.classList.toggle('active', key === id);
    if (key !== id) useGpu(t, false);   // release the hidden terminal's WebGL context now
  }
  syncVisibility();                     // attach the one now in front, schedule detaching the rest
  const t = state.open.get(id);
  // Switching to a session is using it: it takes the size.
  if (t) requestAnimationFrame(() => {
    claim(t);
    t.term.focus();
    updateScrollAffordance(t);
  });
  updateFitPill();
  updateChrome();
  renderSessions();
  updateMouseHint();
}

// Local-only cleanup after a session is killed server-side: tear down its
// xterm instance and websocket and drop it from state.open. No longer exposed
// as its own user-facing action (there used to be a top tab-bar ✕ for this —
// removed because "closes the tab but doesn't kill the session" was exactly
// the confusing half-close the sidebar's ✕ didn't have).
function detachTerminal(id) {
  const t = state.open.get(id);
  if (!t) return;
  t.closing = true;
  if (t.reconnectTimer) clearTimeout(t.reconnectTimer);
  hideSched.cancel(id);
  const ws0 = t.ws;
  t.ws = null;   // (the stale-socket guards in connect() ignore this socket from here on)
  if (t._stopMomentum) { try { t._stopMomentum(); } catch {} }
  if (t.ro) { try { t.ro.disconnect(); } catch {} }
  try { ws0 && ws0.close(); } catch {}
  t.term.dispose();
  t.pane.remove();
  state.open.delete(id);
  if (state.activeId === id) {
    const next = state.open.keys().next();
    state.activeId = next.done ? null : next.value;
    if (state.activeId) setActive(state.activeId);
  }
  updateChrome();
  renderSessions();
}

// Close is optimistic: the tab and the row go at once, and the DELETE (which
// waits for ptyd to take the process tree down, a few hundred ms on Windows)
// runs behind it. A failed close puts the row back and says so, instead of
// leaving a session that silently survived.
function killSession(id) { closeOptimistically(id); }
function forgetSession(id) { closeOptimistically(id); }

async function closeOptimistically(id) {
  state.closing.add(id);
  if (state.open.has(id)) detachTerminal(id);
  state.sessions = state.sessions.filter((x) => x.id !== id);
  state.restorable = state.restorable.filter((x) => x.id !== id);
  syncSidebar();
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (e) {
    state.closing.delete(id);
    toast(`Close failed: ${e.message}`, 'err');
  }
  refresh();
}

// Re-open a session archived from a previous run, then focus it.
async function restoreSession(id) {
  try {
    const session = await api(`/api/sessions/${encodeURIComponent(id)}/restore`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    await refresh();
    openTerminal(session.id, session.title, session.kind);
    if (isMobile()) closeDrawer();
  } catch (e) {
    window.alert('Restore failed: ' + e.message);
  }
}

// Drop a restorable entry without re-opening it (a DELETE forgets the archive).

async function renameSession(id, current) {
  const name = window.prompt('Rename session', current || '');
  if (name == null) return;            // cancelled
  const title = name.trim();
  if (!title) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
    });
  } catch {}
  const t = state.open.get(id);        // keep the open terminal's label in sync
  if (t) t.title = title;
  refresh();
}

// ---- on-screen key bar ----------------------------------------------------

function setCtrlArmed(on) {
  state.ctrlArmed = on;
  $('#ctrl-key').classList.toggle('armed', on);
}

function handleKey(key) {
  const t = state.open.get(state.activeId);
  if (!t) return;
  if (key === 'ctrl') { setCtrlArmed(!state.ctrlArmed); return; }
  const seq = KEY_SEQ[key];
  if (seq != null) sendInput(t, seq);
  // Deliberately do NOT focus the terminal here. On iOS focusing summons the
  // on-screen keyboard, which resizes the viewport and shifts the key bar
  // mid-tap — that made rapid arrow presses (e.g. cycling a Claude prompt's
  // options) land on the wrong key or get dropped. The ⌨ key opens the
  // keyboard when the user actually wants to type.
}

// ---- copy (mobile) ---------------------------------------------------------
// "I can't select and copy anything out of the terminal on my phone" is not a
// gesture that was never wired up — it is structural. With the WebGL renderer
// .xterm-screen contains two <canvas> elements and nothing else, .xterm-viewport
// scrolls an empty spacer, and user-select is `none` on both, so a long-press has
// no text to grab and no amount of touch handling would give it any. (Measured;
// see test/mobile/README.md.) xterm's own selection is driven by *mouse* events,
// which a phone doesn't produce.
//
// So we hand the phone something it already knows how to select: the buffer,
// rendered as a <pre>. Native long-press, native handles, native Copy, on every
// browser and either renderer — and it doubles as "copy the last screenful",
// which is what you actually want on a phone anyway.

// Read the buffer back as text. Wrapped rows are re-joined into one logical line
// (xterm stores a wrapped line as several rows), because a copied line that
// carries the terminal's wrap points pastes as ragged nonsense anywhere else.
function terminalText(t, scope) {
  const buf = t.term.buffer.active;
  const first = scope === 'all' ? 0 : buf.viewportY;
  const last = scope === 'all' ? buf.length : Math.min(buf.length, buf.viewportY + t.term.rows);
  const out = [];
  for (let i = first; i < last; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    // isWrapped means "this row is a continuation of the one above".
    if (line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  // A screenful of a TUI is mostly blank padding; trailing empties are noise.
  while (out.length && !out[out.length - 1].trim()) out.pop();
  return out.join('\n');
}

const copyState = { scope: 'screen' };

function openCopySheet() {
  const t = state.open.get(state.activeId);
  if (!t) { toast('Open a terminal first', 'err').close(3000); return; }
  // Unhide BEFORE filling it: a display:none element has no layout, so its
  // scrollHeight is 0 and the scroll-to-newest below would silently do nothing.
  $('#copy-backdrop').classList.remove('hidden');
  renderCopySheet();
}

function renderCopySheet() {
  const t = state.open.get(state.activeId);
  if (!t) return;
  // A full-screen app (opencode, vim, less) runs on the alternate screen, which
  // has no scrollback of its own — so "All scrollback" there is the same text as
  // "Screen". Say so instead of offering a toggle that silently does nothing.
  const alt = onAltBuffer(t);
  if (alt) copyState.scope = 'screen';
  const all = copyState.scope === 'all';
  $('#copy-scope-screen').classList.toggle('active', !all);
  $('#copy-scope-all').classList.toggle('active', all);
  $('#copy-scope-all').disabled = alt;
  $('#copy-scope-all').title = alt
    ? 'This full-screen app has no scrollback of its own — scroll it and copy again'
    : '';
  $('#copy-hint').textContent = alt
    ? 'Long-press to select. A full-screen app keeps no scrollback — this is what is on screen.'
    : 'Long-press to select, or use the buttons below.';
  const pre = $('#copy-text');
  pre.textContent = terminalText(t, copyState.scope);
  // Show the newest output first-thing: the reason to open this is almost always
  // "copy what just happened", and starting at the top of 10k lines of scrollback
  // means scrolling all the way down before you can even start.
  pre.scrollTop = pre.scrollHeight;
}

function closeCopySheet() { $('#copy-backdrop').classList.add('hidden'); }

function copyAll() {
  const t = state.open.get(state.activeId);
  if (!t) return;
  const text = terminalText(t, copyState.scope);
  if (!text) { toast('Nothing to copy', 'err').close(2500); return; }
  copyToClipboard(text);
  toast(`Copied ${text.split('\n').length} lines`, 'ok').close(2500);
  closeCopySheet();
}

function copySelection() {
  const sel = String(window.getSelection() || '');
  if (!sel) { toast('Select some text first — long-press the text above', 'err').close(4000); return; }
  copyToClipboard(sel);
  toast(`Copied ${sel.length} characters`, 'ok').close(2500);
  closeCopySheet();
}

// ---- paste (mobile) -------------------------------------------------------
// iOS Safari doesn't surface the long-press "Paste" menu over xterm's hidden
// helper textarea (worse with the WebGL renderer + our touch capture), so the
// Paste key is the only way in, and it reads the clipboard directly. That path
// needs a secure context: on the plain-HTTP origin `navigator.clipboard` is
// undefined outright, and even over HTTPS iOS asks for a per-read confirmation
// the user can decline. Both land in the same fallback — a real textarea the
// user pastes into manually, where native paste always works.
// Send text the way a paste is supposed to arrive, which is NOT the same as
// typing it. Two things have to happen, and neither used to:
//
//  - Newlines become CR. A terminal's Enter is \r; sending the \n that came off
//    the clipboard means some programs see nothing at all.
//  - When the app has turned bracketed paste on (mode 2004 — Claude Code and
//    opencode both do, measured), the text is wrapped in the paste markers.
//    Without them every newline in a pasted block reads as a *separate Enter*,
//    so pasting a five-line stack trace into Claude Code submitted five prompts,
//    the first of them one line long. That is the whole of "I can't paste into
//    the chat window from my phone": it pasted, then immediately sent, in pieces.
//
// This is what xterm.js does for a native paste; we need our own copy because
// the Paste key bypasses xterm entirely (Safari won't surface its long-press
// Paste menu over xterm's hidden textarea, which is why the key exists).
function pasteInto(t, text) {
  if (!text) return;
  const body = String(text).replace(/\r?\n/g, '\r');
  const bracketed = !!(t.term.modes && t.term.modes.bracketedPasteMode);
  sendInput(t, bracketed ? `\x1b[200~${body}\x1b[201~` : body);
}

async function doPaste() {
  const t = state.open.get(state.activeId);
  if (!t) { toast('Open a terminal first', 'err').close(3000); return; }
  try {
    if (navigator.clipboard && navigator.clipboard.readText) {
      const text = await navigator.clipboard.readText();
      if (text) { pasteInto(t, text); focusTerminal(t); return; }
    }
    throw new Error('clipboard unavailable');
  } catch {
    pasteFallback(t);
  }
}

function pasteFallback(t) {
  const back = document.createElement('div');
  back.id = 'paste-backdrop';
  back.innerHTML =
    '<div id="paste-box">' +
    '<div class="paste-title">Paste your text below, then tap Send</div>' +
    '<textarea id="paste-area" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>' +
    '<div class="dialog-buttons">' +
    '<button class="secondary" id="paste-cancel">Cancel</button>' +
    '<button id="paste-send">Send</button>' +
    '</div></div>';
  document.body.appendChild(back);
  const ta = back.querySelector('#paste-area');
  const close = () => back.remove();
  back.querySelector('#paste-cancel').onclick = close;
  back.querySelector('#paste-send').onclick = () => {
    const v = ta.value;
    close();
    pasteInto(t, v);
    focusTerminal(t);
  };
  back.onclick = (e) => { if (e.target === back) close(); };
  setTimeout(() => ta.focus(), 50);
}

// ---- combobox (custom autocomplete) ---------------------------------------
// A suggestion dropdown we fully control. The native <datalist> popup is
// unreliable for filesystem paths — on Windows it routinely fails to surface
// backslash paths as you type — so we render and filter the list ourselves.
// Used for both the directory field (async, server-backed) and the command
// field (static presets). The input stays free-text: type a new value, pick one,
// or leave it blank.
function makeCombobox(input, listEl, opts) {
  const getItems = opts.getItems;          // (value) => string[] | Promise<string[]>
  const keepOpenOnPick = !!opts.keepOpenOnPick;
  let items = [];
  let active = -1;
  let token = 0;                           // guards against out-of-order async results

  // Bumping `token` cancels any lookup still in flight, so a slow /api/dirs
  // answer can't reopen the list after Enter/Tab/blur dismissed it.
  function close() { token++; listEl.hidden = true; active = -1; }

  function render() {
    listEl.innerHTML = '';
    if (!items.length) { close(); return; }
    items.forEach((val, i) => {
      const row = document.createElement('div');
      row.className = 'combo-item' + (i === active ? ' active' : '');
      row.textContent = val;
      // mousedown (not click) so it fires before the input's blur closes the list.
      row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(val); });
      listEl.appendChild(row);
    });
    listEl.hidden = false;
  }

  function pick(val) {
    if (keepOpenOnPick) {
      // Dirs: append the path separator so the next suggestion lists its children
      // and the user can keep drilling in. Infer the separator from the value
      // (backslash on Windows, slash elsewhere).
      const sep = val.includes('\\') ? '\\' : '/';
      input.value = val.endsWith(sep) ? val : val + sep;
      input.focus();
      update();
    } else {
      input.value = val;
      close();
      input.focus();
    }
  }

  async function update() {
    const my = ++token;
    let result;
    try { result = await getItems(input.value); } catch { result = []; }
    if (my !== token) return;              // a newer query superseded this one
    items = (result || []).slice(0, 50);
    active = -1;
    render();
  }

  input.addEventListener('input', update);
  input.addEventListener('focus', update);
  input.addEventListener('blur', () => setTimeout(close, 120)); // let a click land first
  input.addEventListener('keydown', (e) => {
    if (listEl.hidden || !items.length) {
      if (e.key === 'ArrowDown') update();
      else if (e.key === 'Enter' || e.key === 'Tab') close(); // cancel a lookup still in flight
      return;                              // let Enter/Escape bubble (submit/close dialog)
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; render(); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); e.stopPropagation(); pick(items[active]); }
    else if (e.key === 'Enter') { close(); } // nothing highlighted: dismiss, let Enter bubble to submit
    else if (e.key === 'Tab') {
      // Accept the highlighted suggestion (if any), close the list and let the
      // browser move focus on. Dirs get their separator, as a click would.
      if (active >= 0 && !e.shiftKey) {
        const val = items[active];
        const sep = val.includes('\\') ? '\\' : '/';
        input.value = keepOpenOnPick && !val.endsWith(sep) ? val + sep : val;
      }
      close();
    }
    else if (e.key === 'Escape') { e.stopPropagation(); close(); } // close list, not dialog
  });

  return { update, close };
}

// ---- new terminal dialog --------------------------------------------------

const DEFAULT_COMMAND = 'claude --dangerously-skip-permissions';
const COMMAND_PRESETS = [
  'claude --dangerously-skip-permissions',
  'claude --dangerously-skip-permissions --resume',
  'claude',
  'claude --resume',
  'agent --trust --force',
  'agent --trust --resume',
  'opencode',
  'opencode --auto',
  // OpenCode on this machine's own model (../local-agent), by thinking level; the first asks before it acts.
  'local-agent code',
  'local-agent code --think none --auto',
  'local-agent code --think low --auto',
  'local-agent code --think high --auto',
];

let cwdCombo = null;
let cmdCombo = null;

// Suggestions for the directory field: recents when empty, else live filesystem
// subdirectories matching what's typed.
async function dirItems(value) {
  if (!value.trim()) {
    try { return (await api('/api/recents')).recents || []; } catch { return []; }
  }
  try { return (await api('/api/dirs?path=' + encodeURIComponent(value))).dirs || []; }
  catch { return []; }
}

// Suggestions for the command field: the presets, filtered by what's typed.
function commandItems(value) {
  const v = value.trim().toLowerCase();
  // Plus the model stack's tiers as launch commands (web/coreFour.js, termhub/model-stack.json).
  const presets = COMMAND_PRESETS.concat((window.coreFourPresets || []).filter((c) => !COMMAND_PRESETS.includes(c)));
  const matches = presets.filter((c) => c.toLowerCase().includes(v));
  // Don't bother showing a lone suggestion identical to what's already typed.
  if (matches.length === 1 && matches[0].toLowerCase() === v) return [];
  return matches;
}

function openDialog() {
  $('#dialog-title').textContent = 'New terminal';
  $('#dlg-cmd').value = DEFAULT_COMMAND; // editable; clear it for a plain shell
  $('#dlg-cwd').value = '';
  $('#dlg-title').value = '';
  $('#dlg-error').textContent = '';
  if (cwdCombo) cwdCombo.close();
  if (cmdCombo) cmdCombo.close();
  $('#dialog-backdrop').classList.remove('hidden');
  setTimeout(() => $('#dlg-cwd').focus(), 50);
}

function closeDialog() {
  $('#dialog-backdrop').classList.add('hidden');
  if (cwdCombo) cwdCombo.close();
  if (cmdCombo) cmdCombo.close();
}

// True from the first submit until the POST settles. A second click or Enter in
// that window is ignored, so impatience can't mint several terminals.
let creating = false;

async function submitDialog() {
  if (creating) return;
  creating = true;
  if (cwdCombo) cwdCombo.close();
  if (cmdCombo) cmdCombo.close();
  const cwd = $('#dlg-cwd').value.trim();
  const title = $('#dlg-title').value.trim();
  const command = $('#dlg-cmd').value.trim();
  const openBtn = $('#dlg-open');
  const label = openBtn.textContent;
  openBtn.disabled = true;
  openBtn.textContent = 'Creating…';
  $('#dlg-error').textContent = '';
  try {
    const body = { cols: 80, rows: 24 };
    if (cwd) body.cwd = cwd;
    if (title) body.title = title;
    if (command) body.command = command;
    const session = await api('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    closeDialog();
    // Open the terminal now; the sidebar list catches up in the background.
    // Awaiting refresh() here put a whole GET /api/sessions round trip (or an
    // already-in-flight poll) between the 201 and anything appearing.
    openTerminal(session.id, session.title, session.kind);
    if (isMobile()) closeDrawer();
    // A poll already in flight predates the new session, so run one more after it.
    (refreshing || Promise.resolve()).then(refresh);
  } catch (e) {
    $('#dlg-error').textContent = e.message;
  } finally {
    creating = false;
    openBtn.disabled = false;
    openBtn.textContent = label;
  }
}

// ---- update check ---------------------------------------------------------
// Asks the front (which owns the git checkout) whether HEAD is behind upstream,
// whether termhub itself changed, and whether a running part is older than HEAD.
// Runs hourly in the background to nudge
// the user; the panel lets them check on demand and apply. Applying just opens a
// terminal running the platform updater (windows/update.ps1) — the blue-green
// swap survives the front being replaced under it, so the update is visible and
// the running terminals keep their sessions.

// Hourly: the check also notices a running part older than this checkout (a
// commit made here is never "behind upstream"), and that should not wait a day.
const UPDATE_POLL_MS = 60 * 60 * 1000;
let lastUpdateInfo = null;

async function fetchUpdate(force) {
  const info = await api('/api/update/check' + (force ? '?force=1' : ''));
  lastUpdateInfo = info;
  reflectUpdateButton(info);
  return info;
}

// A stale Claude CLI earns the same dot as a stale checkout. termhub's Claude
// integration is version-coupled (see lib/claudeCli.js) — an unmet pin is the
// difference between session restore working and silently doing nothing — so it
// has to be visible from the sidebar, not just to whoever opens the panel.
function claudeCliStale(info) {
  return !!(info && info.claudeCli && info.claudeCli.installed && info.claudeCli.satisfied === false);
}

function reflectUpdateButton(info) {
  const btn = $('#update-btn');
  if (btn) {
    const avail = !!(info && info.available);
    const cliStale = claudeCliStale(info);
    btn.classList.toggle('available', avail || cliStale);
    btn.textContent = avail || cliStale ? '⟳ Update ●' : '⟳ Update';
    btn.title = avail
      ? (info.behind ? `Update available (${info.behind} commit${info.behind === 1 ? '' : 's'})` : staleSummary(info))
      : cliStale
        ? `Claude CLI ${info.claudeCli.installed} is older than the pinned ${info.claudeCli.minVersion}`
        : 'Check for updates';
  }
  const ver = $('#version-line');
  if (ver) ver.textContent = info && info.version ? info.version : '';
}

// Running parts older than the checkout (lib/update.ts staleParts): commits made
// on this machine are never behind upstream, but what runs can still be old.
function staleSummary(info) {
  const list = (info && info.stale) || [];
  if (!list.length) return '';
  return 'Running code is older than this checkout: ' + list.map((p) =>
    `${p.part} runs ${p.running}` + (p.commits ? ` (${p.commits} commit${p.commits === 1 ? '' : 's'} behind)` : '')).join(', ')
    + '. Update deploys it.';
}

// The Claude CLI row in the panel: version, pin, and — only when it matters — a
// button that runs `claude update` in a visible terminal.
function renderClaudeCliRow(info) {
  const row = $('#update-claude');
  const btn = $('#update-claude-apply');
  if (!row) return;
  const cli = info && info.claudeCli;
  row.className = '';
  if (btn) btn.classList.add('hidden');
  if (!cli) { row.textContent = ''; return; }

  if (!cli.installed) {
    // Not finding the CLI is a lookup failure, not a verdict on the machine —
    // termhub's front can run from a service whose PATH lacks ~/.local/bin.
    row.className = 'warn';
    row.textContent = `Claude CLI: ${cli.error || 'not found'}`
      + (cli.minVersion ? ` (termhub expects ${cli.minVersion} or newer)` : '');
    return;
  }
  const pin = cli.minVersion ? ` · termhub pins ${cli.minVersion}+` : '';
  if (cli.satisfied) {
    row.textContent = `Claude CLI ${cli.installed}${pin}`;
    if (btn) btn.classList.remove('hidden'); // updating early is always allowed
    return;
  }
  row.className = 'warn';
  row.textContent = `Claude CLI ${cli.installed} is older than the pinned ${cli.minVersion}`
    + ' — session restore and the model badge may not work.';
  if (btn) btn.classList.remove('hidden');
}

async function backgroundUpdateCheck() {
  try { await fetchUpdate(false); } catch {}
}

function renderUpdatePanel(info, loading) {
  const status = $('#update-status');
  const commits = $('#update-commits');
  const apply = $('#update-apply');
  commits.innerHTML = '';
  apply.disabled = true;
  status.className = '';
  // Before the early returns below: the CLI row is independent of whether the
  // git check succeeded, and it's most useful on exactly the paths that bail.
  renderClaudeCliRow(loading ? null : info);
  if (loading) { status.textContent = 'Checking…'; return; }
  if (!info) { status.textContent = 'Could not check for updates.'; return; }
  // The button works whatever the check said. The check is advice; the updater
  // script is what decides, and it handles "already up to date" (re-deploys),
  // an offline fetch, a diverged branch and a dirty tree itself. Gating the
  // button on the check meant a failed check — or a stale "up to date" — left
  // no way to update from the UI at all.
  apply.disabled = !info.command;
  apply.textContent = info.available ? 'Update now' : 'Re-deploy';
  if (info.error) {
    status.className = 'warn';
    status.textContent = 'Update check unavailable: ' + info.error
      + (info.command ? ' — you can still run the updater.' : '')
      + (info.stale && info.stale.length ? ' ' + staleSummary(info) : '');
    return;
  }
  if (!info.available) {
    status.className = 'ok';
    status.textContent = `Up to date — ${info.version || info.current}.`
      + (info.fetchOk === false ? ' (offline — compared cached refs)' : '');
    return;
  }
  status.className = 'warn';
  if (!info.behind) { status.textContent = staleSummary(info); return; }
  status.textContent =
    (info.stale && info.stale.length ? staleSummary(info) + ' ' : '') +
    `${info.behind} commit${info.behind === 1 ? '' : 's'} behind ${info.upstream || 'upstream'} — `
    + (info.toolChanged
      ? `changes to ${(info.parts && info.parts.length ? info.parts : ['termhub']).join(', ')}.`
      : 'nothing in the running stack changed (other tools in the repo).');
  if (info.subjects && info.subjects.length) {
    const ul = document.createElement('ul');
    ul.className = 'commit-list';
    for (const c of info.subjects) {
      const li = document.createElement('li');
      li.innerHTML = `<code>${escapeHtml(c.hash)}</code> ${escapeHtml(c.subject)}`;
      ul.appendChild(li);
    }
    commits.appendChild(ul);
  }
}

async function openUpdatePanel() {
  $('#update-backdrop').classList.remove('hidden');
  renderUpdatePanel(lastUpdateInfo, !lastUpdateInfo); // show cached info immediately
  try { await fetchUpdate(false); } catch {}
  renderUpdatePanel(lastUpdateInfo, false);
}

function closeUpdatePanel() { $('#update-backdrop').classList.add('hidden'); }

// ---- restart this machine (lib/machinePower.ts) ------------------------------
// The remote power button. Typing the machine's name is the confirmation, and
// the server checks the same name, so one tab can't restart another machine.
// After the request is accepted the panel watches /api/version: the machine
// going quiet and then answering again is the restart, seen from outside.
let powerInfo = null;
let powerWatch = null;

function powerMachine() { return (powerInfo && powerInfo.machine) || state.machine || ''; }

function setPowerStatus(text, err) {
  const el = $('#power-status');
  el.textContent = text || '';
  el.classList.toggle('err', !!err);
}

function syncPowerButtons() {
  const typed = $('#power-confirm').value.trim().toLowerCase();
  const ok = !!powerMachine() && typed === powerMachine().toLowerCase() && !powerWatch;
  const supported = !powerInfo || powerInfo.supported !== false;
  $('#power-restart').disabled = !ok || !supported;
  $('#power-force').disabled = !ok || !supported;
}

function describeForce(info) {
  const f = info && info.force;
  if (!info || !info.supported) return info ? `Restarting isn't supported on ${info.platform}.` : '';
  if (!f || info.platform === 'win32') return '';
  const kbd = (f.keyboards || []).find((k) => k.writable);
  if (f.rootTrigger) return 'Force path: /proc/sysrq-trigger (running as root).';
  if (f.sysrqAllowsReboot && kbd) return `Force path ready: Alt+SysRq via ${kbd.name || kbd.event}.`;
  if (!f.sysrqAllowsReboot) return `Force path limited: kernel.sysrq=${f.sysrqMask} doesn't allow reboot from the keyboard; only sudo -n is left.`;
  return 'Force path limited: no keyboard this user can write to (add it to the input group); only sudo -n is left.';
}

function lastAttemptText(last) {
  if (!last || !last.steps || !last.steps.length) return '';
  return 'Last attempt (' + last.action + '):\n' + last.steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.step}${s.detail ? ' — ' + s.detail : ''}`).join('\n');
}

async function openPowerPanel() {
  $('#power-backdrop').classList.remove('hidden');
  $('#power-confirm').value = '';
  document.querySelectorAll('.power-machine').forEach((el) => { el.textContent = powerMachine(); });
  setPowerStatus('');
  syncPowerButtons();
  setTimeout(() => $('#power-confirm').focus(), 0);
  try {
    powerInfo = await api('/api/machine/power');
    document.querySelectorAll('.power-machine').forEach((el) => { el.textContent = powerMachine(); });
    setPowerStatus([describeForce(powerInfo), lastAttemptText(powerInfo.last)].filter(Boolean).join('\n'), !powerInfo.supported);
  } catch (e) {
    setPowerStatus(e.status === 404 ? 'This termhub is too old to restart the machine — update it first.' : `Couldn't ask the machine: ${e.message}`, true);
  }
  syncPowerButtons();
}

function closePowerPanel() {
  if (powerWatch) return; // keep it open while we watch the restart
  $('#power-backdrop').classList.add('hidden');
}

async function requestRestart(action) {
  const confirm = $('#power-confirm').value.trim();
  try {
    await api('/api/machine/power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, confirm }),
    });
  } catch (e) {
    setPowerStatus(`Refused: ${e.message}`, true);
    return;
  }
  watchRestart(action);
}

function watchRestart(action) {
  const started = Date.now();
  let wentDown = false;
  setPowerStatus(action === 'force-restart' ? 'Forcing a restart…' : 'Restarting… (forces it if systemd hangs)');
  const tick = async () => {
    const secs = Math.round((Date.now() - started) / 1000);
    let up = false;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch('/api/version', { cache: 'no-store', signal: ctl.signal });
      clearTimeout(t);
      up = r.ok;
    } catch { up = false; }
    if (!up) { wentDown = true; setPowerStatus(`Machine is down — waiting for it to come back (${secs}s)…`); }
    else if (wentDown) {
      clearInterval(powerWatch); powerWatch = null;
      setPowerStatus(`Back up after ${secs}s. Reloading…`);
      setTimeout(() => location.reload(), 1500);
      return;
    } else if (secs > 60) {
      // Still answering: show what the ladder has tried so far.
      try {
        const info = await api('/api/machine/power');
        setPowerStatus(`Still up after ${secs}s.\n${lastAttemptText(info.last)}`, true);
      } catch { /* went down between the two calls */ }
    }
    if (secs > 900) {
      clearInterval(powerWatch); powerWatch = null;
      setPowerStatus(wentDown ? 'Not back after 15 minutes — it may need someone on site.' : 'Never went down. See the last attempt above.', true);
      syncPowerButtons();
    }
  };
  powerWatch = setInterval(tick, 5000);
  syncPowerButtons();
}

async function recheckUpdate() {
  renderUpdatePanel(null, true);
  try { await fetchUpdate(true); } catch {}
  renderUpdatePanel(lastUpdateInfo, false);
}

// Run an update command in a fresh terminal the user watches. Shared by the
// termhub updater and the Claude CLI one: both are long, both can fail in ways
// only their own output explains, and neither should run invisibly in a service.
async function runUpdateInTerminal(command, title, cwd, btn) {
  if (btn) btn.disabled = true;
  try {
    const body = { cols: 80, rows: 24, command, title };
    if (cwd) body.cwd = cwd;
    const session = await api('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    closeUpdatePanel();
    await refresh();
    openTerminal(session.id, session.title, session.kind);
    if (isMobile()) closeDrawer();
  } catch (e) {
    $('#update-status').className = 'warn';
    $('#update-status').textContent = 'Could not start update: ' + e.message;
    if (btn) btn.disabled = false;
  }
}

async function applyUpdate() {
  const info = lastUpdateInfo;
  if (!info || !info.command) return;
  // The termhub updater also runs `claude update` (see lib/update.js), so this
  // covers the CLI too — the separate button exists for updating just the CLI.
  await runUpdateInTerminal(info.command, 'termhub update', info.cwd, $('#update-apply'));
}

async function applyClaudeUpdate() {
  const cli = lastUpdateInfo && lastUpdateInfo.claudeCli;
  if (!cli || !cli.updateCommand) return;
  await runUpdateInTerminal(cli.updateCommand, 'claude update', null, $('#update-claude-apply'));
}

// ---- voice: spoken announcements + hands-free replies -----------------------
// Two halves that share one strip of UI:
//   OUT — sessiond says an armed Claude session is waiting on you (`/ws/voice`),
//         we chime, ask /api/tts for a WAV and play it.
//   IN  — once the clip ends we open the mic, transcribe with the Web Speech
//         API, read the first few words back, and after a 3 s undo window type
//         the text into that session's terminal.
//
// Everything here is measured against the user's actual iPhone (iOS 18.7 /
// Safari 26.5.2), and three of those measurements shape the whole design:
//   1. Gesture-free `recognition.start()` works, so the loop can genuinely run
//      hands-free — but the FIRST start of a page load costs 3.05 s, so we spend
//      that inside the "Enable voice" tap.
//   2. `onerror: 'aborted'` and `'no-speech'` are the normal rhythm of that loop
//      (they fire whenever a recogniser is stopped or hears nothing), not
//      failures. Treating them as failures kills the feature on the first quiet
//      moment.
//   3. `continuous` is ignored: each recognition is exactly one utterance, so we
//      re-arm on every `onend`.
// And one hardware fact: the user is on Bluetooth headphones, where opening the
// mic flips iOS to the mono HFP route. Never hold the mic open while audio is
// playing, and don't re-open it more often than the conversation needs.

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

// termhub answers on two URLs at once: plain HTTP on the tailnet IP, and HTTPS
// via Tailscale Serve. Only the second is a secure context, and the Web Speech
// API lives only there — so an old bookmark on the HTTP address can hear
// announcements (an <audio> element doesn't care) but can never talk back.
// Rather than let the mic silently do nothing, we say so and hand over the
// address to switch to. navigator.clipboard has exactly the same constraint;
// see execCopyFallback near the top of this file.
//
// That address has to come from the SERVER. This used to be built here as
// `https://${location.hostname}:7443`, which is wrong in both halves on the
// origin where it is the only thing shown: on plain HTTP `location.hostname` is
// the raw tailnet IP, and Serve's cert covers only the MagicDNS name, so the URL
// could not connect at all — and the port is whatever Serve was configured with,
// not a constant. `/api/secure-url` reads both off Serve's own config, and
// answers null rather than guessing. See lib/serveUrl.js.
const SECURE = window.isSecureContext !== false;
// getUserMedia is what the server-side transcription path records with
// (web/voiceCapture.js -> POST /api/transcribe). Like Web Speech it exists only
// in a secure context: on plain HTTP `navigator.mediaDevices` is undefined.
const HAS_GUM = SECURE && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
  && !!(window.AudioContext || window.webkitAudioContext);
const canListen = () => SECURE && (!!SpeechRec || HAS_GUM);

// Three outcomes, not two, and collapsing them is how this message goes back to
// lying. "Serve publishes nothing for this front" is a fact worth stating; "the
// probe didn't answer" is not the same fact, and asserting the first when we
// only know the second is the exact failure this whole change exists to remove.
// The probe genuinely fails in a routine case: static files are read from disk
// per request, so a pulled-but-not-yet-restarted front serves this new client
// from an old process that has no /api/secure-url route and 404s it.
let secureAddr = null;           // resolved address, once known
let secureProbe = 'pending';     // 'pending' | 'found' | 'none' | 'unknown'

function secureHint() {
  if (secureProbe === 'found') return `Voice input needs the secure address: ${secureAddr}`;
  if (secureProbe === 'none') {
    return 'Voice input needs an HTTPS address — Tailscale Serve publishes none for this machine';
  }
  // 'pending' or 'unknown': say what is needed without naming an address we
  // don't have. Naming the check is more use than a guess would be.
  return 'Voice input needs the machine\'s HTTPS address (tailscale serve status)';
}

// Only asked on the origin that needs the answer. Re-renders the voice strip on
// every outcome — it may already be showing the pending wording.
if (!SECURE) {
  api('/api/secure-url')
    .then((r) => {
      secureAddr = (r && r.secureUrl) || null;
      secureProbe = secureAddr ? 'found' : 'none';
    })
    .catch(() => { secureProbe = 'unknown'; })
    .then(() => renderVoice());
}

// Matched against INTERIM results. The final transcript lands ~1.9 s after the
// last word on device — most of a 3 s window — so waiting for it would make
// saying "stop" useless.

// ---- voice diagnostics ------------------------------------------------------
// The voice loop's failure mode is invisible: the strip says "listening" while
// no recogniser is actually live, and there is no console on a phone. Append
// `?voicedebug=1` to the URL for an on-screen event log that can be read (or
// screenshotted) straight off the device. Off — and free — otherwise.
const VOICE_DEBUG = /[?&]voicedebug=1\b/.test(location.search);
const vlogLines = [];
function vlog(msg) {
  if (!VOICE_DEBUG) return;
  const t = new Date().toISOString().slice(14, 23);
  vlogLines.push(`${t} ${msg} [want=${rec.want ? 1 : 0} sr=${rec.sr ? 1 : 0} play=${voice.playing ? 1 : 0}`
    + ` draft=${voice.draft ? voice.draft.text.length : 0} q=${voice.queue.length}]`);
  while (vlogLines.length > 40) vlogLines.shift();
  const box = document.getElementById('voice-debug');
  if (box) { box.textContent = vlogLines.join('\n'); box.scrollTop = 1e9; }
}

// How long a silence ends your turn. Measured against real speech: iOS returns
// a final transcript ~1.9 s after your last word, so anything under ~3 s cuts
// people off mid-thought. Four seconds leaves room to think without making the
// end of every turn feel like a wait.
const SEND_SILENCE_MS = 4000;
// A ceiling on an open mic MID-DICTATION — words are banked but nothing more
// has been heard for this long, which means the recogniser wedged rather than
// that the user is thinking. Waiting to *start* talking is unlimited (see
// bumpIdle). Hitting this sends the draft; it never discards it.
const LISTEN_IDLE_MS = 45000;
const REARM_MS = 250;          // breathing room for iOS to release the mic
// How long a freshly-opened mic is immune to a `busy` closing it (see onBusy).
const BUSY_GRACE_MS = 2500;
const VOICE_PING_MS = 25000;
const SPOKEN_TURNS_MAX = 200;  // bound on the reconnect-dedupe set
// Arming several already-idle sessions in a row makes the server announce each
// one's last turn at once. Two summaries back to back is a briefing; four is
// noise you tune out — past this the rest collapse into a single line.
const QUEUE_SPEAK_MAX = 2;

const voice = {
  ws: null, attempts: 0, pingTimer: null, reconnectTimer: null,
  unlocked: false,       // the one required user gesture has happened
  pumping: false,        // guards the queue against two concurrent drains
  ctx: null,             // AudioContext kept alive purely for the chime
  audio: null,           // the single <audio> element every announcement uses
  tts: { available: false, engine: null, voice: '', voices: [] },
  armed: new Set(),      // session ids, mirrored from /api/sessions + `armed` events
  queue: [],             // pending `waiting` messages, spoken one at a time
  playing: false,
  spokenTurns: new Set(),
  draft: null,           // {sessionId, text, timer} — dictation accumulating between silences
  editing: null,         // {sessionId} while the aborted-text editor is open
  status: '',
  line: '',              // the 🔊/🎤 line under the status
  // --- voice commands (see the section near the bottom of this file) ---------
  muted: false,          // "Sputnik, quiet" — stay armed, stop announcing
  volume: 1,             // "louder" / "quieter"
  rate: 1,               // "faster" / "slower"
  confirm: null,         // {kind, sessionId, title, timer} awaiting a spoken yes
  commandHold: false,    // an interim opened with the wake word: send timer frozen
};

const rec = {
  sr: null,              // the live SpeechRecognition, or null between utterances
  want: false,           // we want the mic open (survives across re-arms)
  sessionId: null,       // where a transcript would be sent
  idleUntil: 0,
  idleTimer: null,
  openedAt: 0,           // when this listening stretch began (see onBusy)
  restartTimer: null,
  errors: 0,             // consecutive REAL errors ('aborted'/'no-speech' don't count)
  lastError: '',         // the last real error code, named when the loop gives up
  lang: '',              // overrides navigator.language after 'language-not-supported'
  denied: false,
  warmed: false,
};

// ---- audio out --------------------------------------------------------------

// Real (silent) 8-bit PCM samples. Played through the very <audio> element every
// announcement will use, from inside the unlock gesture — belt and braces over
// the AudioContext ritual below, and cheaper than shipping an audio asset.
function silentWav(ms) {
  const rate = 8000;
  const n = Math.round((rate * ms) / 1000);
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const put = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  put(0, 'RIFF'); v.setUint32(4, 36 + n, true); put(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  put(36, 'data'); v.setUint32(40, n, true);
  new Uint8Array(buf, 44).fill(128); // 8-bit PCM silence is 0x80, not 0
  return new Blob([buf], { type: 'audio/wav' });
}

// The chime is load-bearing, not decoration. From "Claude finished" to "audio
// starts" is ~7.5 s whenever the turn is long enough to go through the
// summariser model, which is the common case; seven seconds of dead air reads
// as broken. So this fires synchronously the instant the event lands — before
// the /api/tts round-trip, and independent of whatever the playback queue is
// doing — and it's an oscillator rather than a file so there's nothing to load.
function chime() {
  const ctx = voice.ctx;
  if (!ctx) return;
  // iOS suspends the context when the tab is backgrounded. Nudging it is free,
  // and the notes below are scheduled on the clock, so they land on resume.
  if (ctx.state === 'suspended') { try { ctx.resume(); } catch {} }
  try {
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, t0);          // two quick notes, rising:
    osc.frequency.setValueAtTime(1318.5, t0 + 0.09); // reads as "ready", not "error"
    // Quiet, and shaped rather than square, because this fires often and lands
    // straight in the user's headphones.
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.07, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.2);
  } catch {}
}

// A single soft note on send. The user asked for the spoken "sending: …"
// read-back to go away, but silence after speaking reads as "did that work?" —
// so acknowledge with a sound that costs no time.
function sendBlip() {
  const ctx = voice.ctx;
  if (!ctx) return;
  if (ctx.state === 'suspended') { try { ctx.resume(); } catch {} }
  try {
    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, t0);   // one note, falling away — "gone"
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.05, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.16);
  } catch {}
}

// The one gesture iOS demands. Must stay fully synchronous: every unlock here
// only counts while we're still inside the tap's call stack.
function enableVoice({ warm = true } = {}) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (Ctx && !voice.ctx) { try { voice.ctx = new Ctx(); } catch {} }
  if (voice.ctx) {
    try { voice.ctx.resume(); } catch {}
    // Producing one buffer inside a gesture is what flips the context from
    // `suspended` to `running` for the rest of the page's life.
    try {
      const src = voice.ctx.createBufferSource();
      src.buffer = voice.ctx.createBuffer(1, 1, 22050);
      src.connect(voice.ctx.destination);
      src.start(0);
    } catch {}
  }
  if (!voice.audio) {
    const el = document.createElement('audio');
    el.setAttribute('playsinline', '');
    el.preload = 'auto';
    document.body.appendChild(el);
    voice.audio = el;
    playBlob(silentWav(60));
  }
  if (warm) warmUpRecognition();
  voice.unlocked = true;
  // "Enable voice" is one button, so it had better mean voice is on. Requiring
  // a second, separate 🔊 tap on the session row is a distinction the user does
  // not have in their head — they turned voice on, then sat waiting for an
  // announcement that was never armed. Arm whatever they're looking at. The
  // per-session 🔊 stays for running several sessions and choosing between them.
  armActiveSessionForVoice();
  voice.status = 'voice ready';
  // Said once, as a toast: a permanent strip line for a fact that never changes
  // is noise the user has to read past every time they look down.
  if (!voice.tts.available) {
    toast('No speech synthesis on this machine: announcements will be text only').close(6000);
  }
  // Playback works fine on the plain-HTTP origin; only the microphone doesn't.
  // Say which half the user is getting, and where the other half lives.
  if (!SECURE) voice.line = `🎤 ${secureHint()}`;
  else if (!SpeechRec && !HAS_GUM) voice.line = '🎤 This browser has no speech recognition — 🎤 opens a text box instead';
  renderVoice();
  syncSidebar();
}

// Absorb the measured 3.05 s cost of a page's first `start()` here, in the tap,
// so it can't land in the middle of a conversation later. Every start after
// this one was ~10 ms on device.
function warmUpRecognition() {
  if (!SpeechRec || rec.warmed) return;
  rec.warmed = true;
  let sr;
  try { sr = new SpeechRec(); } catch { return; }
  sr.continuous = false;
  sr.interimResults = false;
  sr.onerror = () => {};                // 'aborted' is the expected outcome here
  sr.onstart = () => { setTimeout(() => { try { sr.abort(); } catch {} }, 50); };
  try { sr.start(); } catch { rec.warmed = false; return; }
  // If onstart never comes (permission prompt dismissed, engine unavailable),
  // don't leave a recogniser sitting on the mic.
  setTimeout(() => { try { sr.abort(); } catch {} }, 4000);
}

function playBlob(blob) {
  return new Promise((resolve) => {
    const el = voice.audio;
    if (!el) return resolve();
    const url = URL.createObjectURL(blob);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      el.removeEventListener('ended', done);
      el.removeEventListener('error', done);
      URL.revokeObjectURL(url);
      resolve();
    };
    // A clip that never fires `ended` (a decode that quietly stalls) would wedge
    // the queue for good, so cap it well past any plausible announcement.
    const guard = setTimeout(done, 90000);
    el.addEventListener('ended', done);
    el.addEventListener('error', done);
    el.src = url;
    // Re-applied per clip rather than set once: assigning `src` resets
    // playbackRate in some engines, and "Sputnik, slower" has to still be in
    // force three announcements later.
    try { el.volume = voice.volume; } catch {}
    try { el.playbackRate = voice.rate; } catch {}
    const p = el.play();
    if (p && p.catch) p.catch(() => done());
  });
}

// Synthesize and play, start to finish. Returns when the audio has stopped —
// the mic is never opened before that (see the echo-guard note at the top).
// Returns 'ok', 'skip' (nothing to say, or no synthesis on this machine) or
// 'fail' (we tried and got nothing audible) so callers can tell the user which.
//
// `force` is for speech the user just explicitly asked for — a command
// acknowledgement, "read that again". Muting silences ANNOUNCEMENTS; it would
// be perverse for it to also silence the answer to a question.
async function speak(text, { force } = {}) {
  const say = (text || '').trim();
  if (!say || !voice.unlocked || !voice.tts.available) return 'skip';
  if (voice.muted && !force) return 'skip';
  stopListening();
  voice.playing = true;
  vlog('speak start');
  renderVoice();
  try {
    const res = await fetch('/api/tts', withGuard({
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: say }),
    }));
    if (!res.ok) {
      // 503 means piper went away under us — stop asking, and keep announcing on
      // screen. A 400 is this one string's problem (empty, or over the cap), so
      // leave synthesis enabled for the next announcement.
      if (res.status === 503) voice.tts.available = false;
      return 'fail';
    }
    await playBlob(await res.blob());
    return 'ok';
  } catch {
    return 'fail';   // connection lost mid-synthesis; the summary is on screen
  } finally {
    voice.playing = false;
    vlog('speak done');
    renderVoice();
  }
}

// ---- announcement queue -----------------------------------------------------

// A summary can legitimately come back empty — a reply that was nothing but a
// fenced code block flattens to "" — and /api/tts rejects an empty string with
// a 400. Announcing "it's done" is still the useful half of the message, so
// never let an empty summary turn into silence.
function speakableSummary(msg) {
  const s = (msg.summary || '').trim();
  if (s) return s;
  return `${msg.title ? msg.title + ' is' : 'Claude is'} waiting on you.`;
}

function onWaiting(msg) {
  if (!msg.turnUuid) return;
  // The server already announces a turn exactly once; this second guard makes a
  // browser reconnect (or two tabs' worth of history) equally harmless.
  if (voice.spokenTurns.has(msg.turnUuid)) return;
  voice.spokenTurns.add(msg.turnUuid);
  while (voice.spokenTurns.size > SPOKEN_TURNS_MAX) {
    voice.spokenTurns.delete(voice.spokenTurns.values().next().value);
  }
  const summary = speakableSummary(msg);
  if (!voice.unlocked) {
    // Nothing can play yet. Queueing it would mean an announcement arriving
    // minutes stale whenever the user finally taps, so show it instead.
    voice.line = `🔊 ${msg.title ? msg.title + ': ' : ''}${summary}`;
    renderVoice();
    return;
  }
  // Before anything else, and before the /api/tts round-trip: the gap between
  // the turn ending and audio starting is ~7.5 s whenever the summariser model
  // runs, and this is what fills it.
  chime();
  // A newer turn for the same session supersedes an older unspoken one — the
  // stale one is only ever going to confuse.
  voice.queue = voice.queue.filter((m) => m.sessionId !== msg.sessionId);
  voice.queue.push({ sessionId: msg.sessionId, title: msg.title, turnUuid: msg.turnUuid, summary });
  pumpQueue();
}

async function pumpQueue() {
  // `voice.playing` alone isn't enough: when there's no synthesis to do, speak()
  // returns without ever setting it, and two announcements landing together
  // would each drain the queue.
  // `voice.confirm` blocks too: an announcement talking over "Close sw-factory?
  // Say yes." would make the user answer a question they never heard in full.
  if (voice.pumping || voice.playing || voice.draft || voice.editing
    || voice.confirm || !voice.queue.length) return;
  voice.pumping = true;
  try { await drainQueue(); } finally { voice.pumping = false; }
}

async function drainQueue() {
  if (!voice.queue.length) return;
  // Absorb a burst (arming several idle sessions at once) rather than reading
  // every summary at the user. The collapsed entry has no sessionId, so it
  // can't open the mic — you go look at the sidebar for those.
  if (voice.queue.length > QUEUE_SPEAK_MAX) {
    const rest = voice.queue.splice(QUEUE_SPEAK_MAX);
    const names = rest.map((m) => m.title).filter(Boolean).join(', ');
    voice.queue.push({
      sessionId: null, title: '', turnUuid: null,
      summary: `${rest.length} more sessions are waiting${names ? ': ' + names : ''}.`,
    });
  }
  const item = voice.queue.shift();
  // Only say whose turn it is when it's ambiguous — a title on every single
  // announcement gets old fast when you're only listening to one session.
  const prefix = voice.armed.size > 1 && item.title ? `${item.title}. ` : '';
  voice.status = `speaking${item.title ? ' — ' + item.title : ''}`;
  voice.line = `🔊 ${item.summary}`;
  const spoke = await speak(prefix + item.summary);
  // Speech can fail (piper gone, a 400, a dropped connection) long after the
  // chime already promised something. Mark the line so the user knows the text
  // on screen is all they're getting, instead of waiting for audio.
  if (spoke === 'fail') voice.line = `🔊 (couldn't speak this) ${item.summary}`;
  // Anything queued behind this one speaks first: opening the mic just to shut
  // it again for the next clip would flip the Bluetooth route twice for nothing.
  if (voice.queue.length) return drainQueue();
  if (!item.sessionId || !voice.armed.has(item.sessionId)) { voice.status = 'voice ready'; renderVoice(); return; }
  listenFor(item.sessionId);
}

function onBusy(sessionId) {
  voice.queue = voice.queue.filter((m) => m.sessionId !== sessionId);
  // The user is driving that session by hand — get off its mic. (Our own
  // committed text also makes the PTY chatter, but `pending` is already cleared
  // and the mic already closed by then, so this can't cancel our own send.)
  //
  // The grace window is not paranoia: `busy` is driven off PTY output, and
  // Claude Code repaints its own status line for a beat after finishing a turn.
  // A real run here produced a `busy` 117 ms after the announcement started
  // playing. Landing one of those just as the mic opens would close it before
  // the user got a word out, and they'd have no idea why.
  const micSettled = rec.openedAt && Date.now() - rec.openedAt > BUSY_GRACE_MS;
  // …unless we're mid-confirmation. We asked a direct question and the answer
  // is a single word; closing the mic under it would silently cancel a command
  // the user is in the middle of confirming.
  if (rec.want && rec.sessionId === sessionId && micSettled && !voice.confirm) stopListening('busy');
  renderVoice();
}

// "Read that again" — recompute the current summary for whichever session we
// last heard from and speak it. Cheap when the server still has it cached.
//
// `full` asks for the assistant's verbatim last turn instead of the two-sentence
// summary ("Sputnik, read the last message in full"). That path skips the
// summariser model entirely, so it is also the fast one.
async function readAgain({ full } = {}) {
  const id = rec.sessionId || state.activeId;
  if (!id) return;
  stopListening();
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(id)}/voice/summary${full ? '?full=1' : ''}`);
    const say = full ? (r.text || r.summary) : r.summary;
    if (!say) {
      // stopListening() above already closed the mic. Bailing here without
      // re-opening it leaves a hands-free loop with no way back in — the strip
      // says nothing is wrong and the user talks to a dead microphone. Say so,
      // then listen again.
      voice.line = '';
      await ackCommand('nothing to read back', { sessionId: id, status: 'nothing to read back' });
      return;
    }
    voice.line = `🔊 ${say}`;
    renderVoice();
    // Forced: the user asked for this out loud, so muting announcements must
    // not silence the answer.
    await speak(say, { force: true });
    // Same reason as in ackCommand: a `waiting` that arrived while we were
    // reading would otherwise never be drained.
    if (voice.queue.length && !voice.draft && !voice.confirm) { pumpQueue(); return; }
    listenFor(id);
  } catch {
    voice.line = '';
    await ackCommand("couldn't re-read that", { sessionId: id, status: 'could not re-read that turn' });
  }
}

// `hello` says who is armed, not who is currently waiting — and the server
// won't re-announce a turn it has already announced once. So a page reload (or
// iOS discarding the tab in the background) while a session sits waiting means
// that `waiting` never arrives again. Ask each armed session directly instead.
// Sequentially: each of these can spawn a summariser on the server.
async function catchUpArmed(ids) {
  for (const id of ids) {
    try {
      const r = await api(`/api/sessions/${encodeURIComponent(id)}/voice/summary`);
      if (!r.waiting || !r.turnUuid) continue;
      const s = state.sessions.find((x) => x.id === id);
      // Straight through onWaiting, so the uuid dedupe applies and a reconnect
      // that happens to race a live `waiting` can't announce the turn twice.
      onWaiting({ sessionId: id, title: (s && s.title) || '', turnUuid: r.turnUuid, summary: r.summary });
    } catch {
      // session gone, or the summariser failed — nothing to catch up on
    }
  }
}

// ---- speech in --------------------------------------------------------------

// Push the idle deadline out. Two mechanisms on purpose: `idleUntil` is checked
// on every `onend` (the cheap path, since iOS ends a recognition after each
// utterance anyway), and `idleTimer` is a watchdog for the case where a
// recogniser never ends at all — without it a stuck engine would sit on the
// microphone indefinitely, which is exactly the failure the user can't see.
// The watchdog only applies ONCE YOU HAVE STARTED TALKING. Before that the mic
// waits indefinitely: after an announcement you may want a minute to think, and
// a mic that quietly gives up while you are thinking is the same failure as one
// that never opened. Once there is a draft, the deadline exists purely to catch
// a recogniser that wedged mid-dictation — and even then stopListening('idle')
// SENDS what was said rather than binning it.
function bumpIdle() {
  const dictating = !!(voice.draft && voice.draft.text);
  clearTimeout(rec.idleTimer);
  if (!dictating) {
    rec.idleUntil = Infinity;   // thinking time is unlimited by design
    rec.idleTimer = null;
    return;
  }
  rec.idleUntil = Date.now() + LISTEN_IDLE_MS;
  rec.idleTimer = setTimeout(() => { if (rec.want) stopListening('idle'); }, LISTEN_IDLE_MS + 500);
}

function listenFor(sessionId) {
  vlog('listenFor');
  if (!canListen() || rec.denied || !sessionId || !voice.unlocked) { renderVoice(); return; }
  if (!rec.want) rec.openedAt = Date.now();   // a new stretch, not a re-arm
  rec.want = true;
  rec.sessionId = sessionId;
  rec.errors = 0;
  rec.lastError = '';
  bumpIdle();
  if (useServerStt()) startServerCapture('handsfree');
  else { micOwner.claim(); armRecognition(); }
  renderVoice();
}

function armRecognition() {
  if (!rec.want) return;
  // Our own audio is still playing and the mic must never open over it. This is
  // transient, so come BACK — returning here would be a dead end: the only
  // things that call armRecognition are listenFor() and an onend that has
  // already fired, so bailing leaves rec.want true with nothing scheduled. The
  // user sees a mic stuck on "listening" that can never hear anything, forever.
  if (voice.playing) {
    clearTimeout(rec.restartTimer);
    rec.restartTimer = setTimeout(armRecognition, REARM_MS);
    vlog('rearm deferred: audio still playing');
    return;
  }
  // A recogniser is already live — safe to return, because its own onend
  // re-arms, and the idle watchdog catches it if it never ends.
  if (rec.sr) { vlog('rearm skipped: recogniser already live'); return; }
  let sr;
  try { sr = new SpeechRec(); } catch { rec.want = false; renderVoice(); return; }
  sr.lang = rec.lang || navigator.language || 'en-US';
  sr.continuous = false;     // ignored on iOS anyway — one utterance per start
  sr.interimResults = true;  // the undo window is driven off these
  sr.maxAlternatives = 1;
  rec.sr = sr;

  sr.onstart = () => { vlog('onstart'); renderVoice(); };
  sr.onaudiostart = () => vlog('onaudiostart (mic live)');
  sr.onresult = (ev) => handleResult(ev);
  sr.onerror = (ev) => {
    const err = ev && ev.error;
    vlog('onerror ' + err);
    // 'aborted' is what you get for stopping a recogniser that heard nothing,
    // and 'no-speech' is a quiet room. Both are ordinary punctuation in a
    // hands-free loop — re-arm (in onend) and say nothing about it.
    if (SpeechErrors.isBenign(err)) return;
    rec.lastError = err || 'unknown';
    clientLog('speech-error', {
      error: rec.lastError, message: ev && ev.message, srLang: sr.lang, attempt: rec.errors + 1,
    });
    if (SpeechErrors.isTerminal(err)) {
      // The user (or the OS) said no. Retrying can't help, so stop and say
      // WHICH no: `service-not-allowed` is Dictation/Siri being off on iOS,
      // not a site permission, and calling both "microphone blocked for this
      // site" sent the user to a settings page that was already fine.
      rec.denied = true;
      rec.want = false;
      voice.status = SpeechErrors.describe(err, { ios: IS_IOS, standalone: isStandalone() });
      toast(voice.status, 'err').close(12000);
      return;
    }
    // A phone set to a language the recogniser can't do. Everything on top of
    // it (the wake word, commands, the read-back) is English anyway, so fall
    // back once rather than spend five retries failing identically.
    if (err === 'language-not-supported' && rec.lang !== 'en-US') {
      rec.lang = 'en-US';
      toast(SpeechErrors.describe(err), 'ok').close(5000);
      return;
    }
    rec.errors += 1;
  };
  sr.onend = () => {
    vlog('onend');
    if (rec.sr === sr) rec.sr = null;   // a newer instance may already be live
    // An interim that opened with the wake word froze the send timer, but this
    // utterance ended without ever producing a final (a dropped recognition, a
    // 'no-speech'). Nothing will unfreeze it, so the draft would sit there
    // forever. Put the timer back.
    if (voice.commandHold) {
      voice.commandHold = false;
      if (voice.draft) { showDraft(''); restartSendTimer(); }
    }
    if (!rec.want) { renderVoice(); return; }
    if (Date.now() > rec.idleUntil) { stopListening('idle'); return; }
    if (rec.errors >= 5) { stopListening('error'); return; }
    // Back off on real errors so a broken speech service can't become a spin
    // loop; otherwise just enough of a pause for iOS to hand the mic back.
    const delay = rec.errors ? Math.min(4000, 500 * rec.errors) : REARM_MS;
    rec.restartTimer = setTimeout(armRecognition, delay);
  };

  try { sr.start(); vlog('start() called'); }
  catch (e) {
    vlog('start() THREW');
    clientLog('speech-start-threw', { name: e && e.name, message: e && e.message });
    rec.sr = null;
    rec.restartTimer = setTimeout(armRecognition, 500);
  }
}

function stopListening(reason) {
  // The 45 s watchdog firing mid-dictation must not bin what was already said —
  // send it rather than lose it. (sendDraft calls back in here with no reason,
  // after clearing the draft, so this can't recurse.)
  if (reason === 'idle' && voice.draft && voice.draft.text) { sendDraft(); return; }
  const wasOn = rec.want;
  rec.want = false;
  clearTimeout(rec.restartTimer);
  clearTimeout(rec.idleTimer);
  rec.restartTimer = null;
  rec.idleTimer = null;
  const sr = rec.sr;
  rec.sr = null;
  if (sr) { try { (sr.abort || sr.stop).call(sr); } catch {} }  // → onerror 'aborted', benign
  // The recorded-audio engine: release the mic, the wake lock and the claim.
  // A deliberate stop (or another tab taking the mic) also drops whatever is
  // still being transcribed — the same as aborting a recogniser mid-utterance.
  if (reason === 'off' || reason === 'taken') stt.gen += 1;
  stopServerCapture();
  micOwner.release();
  if (reason === 'idle' && wasOn) {
    voice.status = 'mic off — quiet for a while. Tap 🎤 to talk';
    toast('Mic closed after 45s of silence — tap 🎤 to talk', 'ok').close(6000);
  } else if (reason === 'error' && wasOn) {
    // Name the cause: "keeps failing" alone was the "weird error" — the code
    // that decides what to do about it (mic busy? no internet?) was dropped.
    voice.status = rec.lastError
      ? SpeechErrors.describe(rec.lastError, { ios: IS_IOS, standalone: isStandalone() })
      : 'speech recognition keeps failing — tap 🎤 to retry';
    toast(voice.status, 'err').close(12000);
  } else if (reason === 'off' && wasOn) {
    voice.status = 'mic off';
  } else if (reason === 'hidden' && wasOn) {
    voice.status = 'mic paused while the page was hidden — tap 🎤 to resume';
  } else if (reason === 'taken' && wasOn) {
    voice.status = 'mic is in use in another tab — tap 🎤 to take it back';
  }
  renderVoice();
}

// ---- speech in, recorded here and transcribed on the machine ------------------
//
// The browser's SpeechRecognition is the least dependable part of the loop on a
// phone: Dictation switched off, the home-screen app, the phone's language,
// Android's beep on every start(), no route to Apple's or Google's service. So
// when the machine can transcribe (`GET /api/transcribe` -> available: its own
// voice-dictation whisper, or a peer termhub's), 🎤 records here instead:
// getUserMedia -> AudioWorklet (ScriptProcessor on old Safari) -> 16 kHz ->
// energy VAD -> one WAV per utterance -> `POST /api/transcribe` -> the same
// command/draft handling a recogniser's final result gets. The capture code is
// web/voiceCapture.js, shared with the PA's /talk page.
//
// Two ways to talk:
//   hold 🎤   push-to-talk: records while held, sends on release. The gesture
//             for a phone — no open mic on a speaker, no VAD guessing.
//   tap 🎤    hands-free: the VAD ends each utterance after ~700 ms of quiet
//             (`localStorage['termhub.vadEndMs']`, 400-1500), and the draft
//             goes after SEND_SILENCE_MS, exactly as with Web Speech.
// Web Speech stays the fallback: a 503 from /api/transcribe (no whisper here or
// on any peer), no getUserMedia, or `localStorage['termhub.voiceEngine'] =
// 'browser'` to prefer it.

const HOLD_MS = 300;             // a press longer than this is push-to-talk
const NO_FRAMES_MS = 2500;       // a mic that delivers nothing this long is stuck
const STT_RECHECK_MS = 60000;    // re-ask /api/transcribe after a "no" this old

const stt = {
  server: null,        // null = not asked yet, true/false = GET /api/transcribe
  reason: '',          // why not, when server === false
  backend: null,       // 'local' | 'peer'
  checkedAt: 0,
  checking: null,
  cap: null,           // VoiceCapture.createMicCapture while the mic is open
  recorder: null,      // VoiceCapture.createUtteranceRecorder for this stretch
  resampler: null,
  rate: 0,
  mode: null,          // 'ptt' | 'handsfree'
  ptt: false,          // the 🎤 button is being held
  pending: 0,          // utterances uploaded, text not back yet
  chain: Promise.resolve(),   // results are applied in the order they were spoken
  gen: 0,              // bumped by a deliberate stop: late results are dropped
  lastSampleAt: 0,
  noFramesTimer: null,
  resumeHint: false,   // the mic was on when the page was hidden
};

const micOwner = VoiceCapture.createMicOwner({
  app: 'termhub',
  onTaken: ({ app }) => {
    if (!rec.want && !stt.cap) return;
    vlog('mic taken by ' + app);
    stopListening('taken');
    toast(`Mic handed to ${app === 'termhub' ? 'another termhub tab' : app} — tap 🎤 to take it back`, 'ok').close(6000);
  },
});
const wakeLock = VoiceCapture.createWakeLock();

function preferBrowserEngine() {
  try { return localStorage.getItem('termhub.voiceEngine') === 'browser' && !!SpeechRec; } catch { return false; }
}

function vadEndMs() {
  let v = NaN;
  try { v = Number(localStorage.getItem('termhub.vadEndMs')); } catch {}
  return Number.isFinite(v) && v > 0 ? v : VoiceCapture.VAD_DEFAULTS.endMs;
}

// Record here and transcribe on the machine? Optimistic while unknown: the
// first upload answers the question (a 503 flips to Web Speech).
function useServerStt() {
  return HAS_GUM && stt.server !== false && !preferBrowserEngine();
}

function checkServerStt(force) {
  if (!HAS_GUM) return Promise.resolve(false);
  if (stt.checking) return stt.checking;
  if (!force && stt.server !== null && (stt.server || Date.now() - stt.checkedAt < STT_RECHECK_MS)) {
    return Promise.resolve(stt.server);
  }
  stt.checking = api('/api/transcribe')
    .then((r) => { stt.server = !!r.available; stt.reason = r.reason || ''; stt.backend = r.backend || null; })
    // An old front has no route (404): the browser engine, as before.
    .catch(() => { stt.server = false; stt.reason = 'this termhub has no /api/transcribe'; })
    .then(() => { stt.checkedAt = Date.now(); vlog(`stt server=${stt.server} ${stt.reason}`); return stt.server; })
    .finally(() => { stt.checking = null; });
  return stt.checking;
}

function newRecorder(mode) {
  return VoiceCapture.createUtteranceRecorder({
    mode: mode === 'ptt' ? 'manual' : 'vad',
    vad: { endMs: vadEndMs() },
  });
}

// Open the mic (or switch an open one between modes). Called from listenFor()
// for hands-free and from the 🎤 press for push-to-talk. The AudioContext was
// created and resumed synchronously in the tap (enableVoice); getUserMedia
// itself needs no gesture.
async function startServerCapture(mode) {
  stt.mode = mode;
  stt.ptt = mode === 'ptt';
  if (stt.cap) { stt.recorder = newRecorder(mode); renderVoice(); return; }
  if (document.hidden) { stt.resumeHint = true; rec.want = false; renderVoice(); return; }
  if (voice.playing) {
    // Never open the mic over our own audio (see the echo note at the top).
    clearTimeout(rec.restartTimer);
    rec.restartTimer = setTimeout(() => { if (rec.want && !stt.cap) startServerCapture(stt.mode || 'handsfree'); }, REARM_MS);
    return;
  }
  if (!voice.ctx) enableVoice({ warm: false });
  const ctx = voice.ctx;
  if (!ctx) { fallBackToBrowser('no AudioContext'); return; }
  stt.recorder = newRecorder(mode);
  stt.resampler = null;
  stt.lastSampleAt = 0;
  const cap = VoiceCapture.createMicCapture({
    ctx,
    onSamples: onMicSamples,
    onEnded: (why) => {
      if (stt.cap !== cap) return;
      clientLog('mic-ended', { why, mode: stt.mode });
      stopListening('ended');
      toast('The microphone was taken away (a call, Siri, or another app) — tap 🎤 to talk', 'err').close(8000);
    },
  });
  stt.cap = cap;
  micOwner.claim();
  wakeLock.acquire();
  renderVoice();
  let info;
  try {
    info = await cap.start();
  } catch (e) {
    if (stt.cap !== cap) return;   // stopped while the permission prompt was up
    stt.cap = null;
    stt.ptt = false;
    wakeLock.release();
    micOwner.release();
    onMicOpenFailed(e);
    return;
  }
  if (stt.cap !== cap) return;
  vlog(`mic open via ${info.via} @${info.rate}Hz ctx=${info.state}`);
  clearTimeout(stt.noFramesTimer);
  stt.noFramesTimer = setTimeout(() => {
    if (stt.cap !== cap || stt.lastSampleAt) return;
    // The graph is built and nothing arrives: an AudioContext still suspended
    // (opened outside a gesture on iOS), or a capture iOS took away silently.
    clientLog('mic-no-frames', { via: info.via, ctxState: ctx.state, mode: stt.mode });
    stopListening('ended');
    toast('The microphone delivers no audio — tap 🎤 again (audio may still be locked)', 'err').close(8000);
  }, NO_FRAMES_MS);
}

function onMicOpenFailed(e) {
  const name = (e && e.name) || 'Error';
  clientLog('mic-open-failed', { name, message: e && e.message, mode: stt.mode });
  rec.want = false;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    rec.denied = true;
    voice.status = `${SpeechErrors.describe('not-allowed', { ios: IS_IOS, standalone: isStandalone() })} [${name}]`;
    toast(voice.status, 'err').close(12000);
  } else if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
    voice.status = `${SpeechErrors.describe('audio-capture', { ios: IS_IOS, standalone: isStandalone() })} [${name}]`;
    toast(voice.status, 'err').close(12000);
  } else {
    fallBackToBrowser(`${name}: ${(e && e.message) || ''}`);
    return;
  }
  renderVoice();
}

// The recorded-audio path cannot work here (no whisper anywhere, no capture):
// say so once, and carry on with the browser's recogniser if there is one.
function fallBackToBrowser(why) {
  stt.server = false;
  stt.reason = why || stt.reason;
  stt.checkedAt = Date.now();
  const sessionId = rec.sessionId || state.activeId;
  const wanted = rec.want;
  stopServerCapture();
  rec.want = false;
  if (SpeechRec) {
    toast(`Transcribing on the machine isn't available (${stt.reason}) — using the browser's speech recognition`, 'ok').close(7000);
    if (wanted && sessionId) listenFor(sessionId);
  } else {
    toast(`Transcribing on the machine isn't available (${stt.reason}) — type it instead`, 'err').close(8000);
    if (sessionId) openVoiceEditor(sessionId, '');
  }
  renderVoice();
}

function stopServerCapture() {
  clearTimeout(stt.noFramesTimer);
  const cap = stt.cap;
  stt.cap = null;
  stt.recorder = null;
  stt.ptt = false;
  if (cap) cap.stop();
  wakeLock.release();
}

function onMicSamples(chunk, rate) {
  if (!stt.cap || !stt.recorder) return;
  stt.lastSampleAt = Date.now();
  if (!stt.resampler || stt.rate !== rate) { stt.resampler = VoiceCapture.createResampler(rate, 16000); stt.rate = rate; }
  const s16 = stt.resampler.push(chunk);
  if (!s16.length) return;
  const recorder = stt.recorder;
  const ev = recorder.push(s16, performance.now());
  if (!ev) return;
  if (ev.type === 'start') {
    vlog('vad start');
    holdSendTimer();          // talking: the pending send waits for this utterance
    bumpIdle();
    voice.status = 'hearing you…';
    renderVoice();
  } else if (ev.type === 'end') {
    vlog('vad end');
    const ptt = recorder.mode === 'manual';
    submitUtterance(ev.samples, { ptt });
    // Push-to-talk ran past its cap: the button is still held, but this stretch is over.
    if (ptt) { micPress = null; stopListening('ptt'); }
  } else if (ev.type === 'cancel') {
    if (voice.draft) restartSendTimer();
    voice.status = 'listening';
    renderVoice();
  }
}

async function transcribeWav(wav) {
  const res = await fetch('/api/transcribe', withGuard({
    method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
  }));
  let body = {};
  try { body = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.reason = body.reason || '';
    throw err;
  }
  return String(body.text || '');
}

// Uploads go out at once (a second utterance does not wait for the first's
// text), but their results are applied strictly in the order spoken.
function submitUtterance(samples, { ptt }) {
  const sessionId = rec.sessionId;
  const gen = stt.gen;
  const wav = VoiceCapture.encodeWav(samples, 16000);
  stt.pending += 1;
  renderVoice();
  const started = Date.now();
  const result = transcribeWav(wav).then((text) => ({ text }), (err) => ({ err }));
  stt.chain = stt.chain.then(() => result).then(({ text, err }) => {
    stt.pending -= 1;
    if (gen !== stt.gen) { renderVoice(); return; }
    if (err) { onTranscribeFailed(err); return; }
    vlog(`transcribed in ${Date.now() - started}ms: ${text.slice(0, 40)}`);
    onHeard(text, { sessionId, ptt });
  }).catch((e) => { clientLog('transcribe-apply-threw', { message: e && e.message }); });
}

function onTranscribeFailed(err) {
  clientLog('transcribe-failed', { status: err.status || 0, error: err.message, reason: err.reason });
  // No whisper here or on any peer, or a front that predates the route: the
  // browser's recogniser takes over. That utterance is gone — say so.
  if (err.status === 503 && err.reason !== 'busy') {
    fallBackToBrowser(err.message);
    toast('Say that again, please', 'ok').close(4000);
    return;
  }
  if (err.status === 404) { fallBackToBrowser('this termhub has no /api/transcribe'); return; }
  if (voice.draft) restartSendTimer();
  toast(`Couldn't transcribe that: ${err.message}`, 'err').close(7000);
  renderVoice();
}

// A transcript from the machine: the same decisions a recogniser's FINAL result
// gets in handleResult() — a pending confirmation first, then a wake-word
// command, then dictation. Push-to-talk sends on release; hands-free banks it
// in the draft and sends after SEND_SILENCE_MS, so a pause mid-thought still
// never ends the turn.
function onHeard(raw, { sessionId, ptt }) {
  const heard = String(raw || '').trim();
  bumpIdle();
  if (!heard || VoiceCapture.isNoise(heard)) {
    if (voice.draft) restartSendTimer();
    else if (ptt) voice.status = 'nothing heard — hold 🎤 while you talk';
    renderVoice();
    return;
  }
  if (voice.confirm) { resolveConfirm(heard); return; }
  const cmd = VoiceCommands.parse(heard);
  if (cmd) { runVoiceCommand(cmd); return; }
  voice.commandHold = false;
  addToDraft(sessionId || rec.sessionId || state.activeId, heard);
  if (ptt) sendDraft();
  else restartSendTimer();
}

// ---- the 🎤 press: hold = push-to-talk, tap = hands-free ------------------------
//
// pointerdown opens the mic straight away (recording into the push-to-talk
// buffer), so a hold loses no first syllable to the HOLD_MS wait. A release
// before HOLD_MS was a tap: the buffer is dropped and the same open mic turns
// hands-free. Only on the recorded-audio path — with Web Speech, the click
// handler (onMicKey) does what it always did.
let micPress = null;
let swallowClickUntil = 0;

function micTarget() {
  return state.activeId
    || (rec.sessionId && state.sessions.some((s) => s.id === rec.sessionId && s.alive) ? rec.sessionId : null);
}

function onMicDown(e) {
  if (e.button) return;                 // primary button / touch / pen only
  micPress = null;
  // Inside the gesture, synchronously: the AudioContext the capture runs on.
  if (!voice.unlocked) enableVoice({ warm: false });
  else if (voice.ctx && voice.ctx.state === 'suspended') { try { voice.ctx.resume(); } catch {} }
  if (stt.server === null || (stt.server === false && Date.now() - stt.checkedAt > STT_RECHECK_MS)) checkServerStt(true);
  if (rec.want || !canListen() || !useServerStt() || rec.denied) return;   // the click decides
  const target = micTarget();
  if (!target) return;
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
  micPress = { at: Date.now(), target };
  rec.want = true;
  rec.sessionId = target;
  rec.openedAt = Date.now();
  voice.line = '';
  bumpIdle();
  startServerCapture('ptt');
}

function onMicUp() {
  const p = micPress;
  if (!p) return;
  micPress = null;
  swallowClickUntil = Date.now() + 700;
  if (Date.now() - p.at < HOLD_MS) {
    // A tap: hands-free on the mic that is already opening.
    if (!rec.want) return;
    if (stt.cap) startServerCapture('handsfree');
    else { stt.mode = 'handsfree'; stt.ptt = false; }
    voice.status = 'listening';
    renderVoice();
    return;
  }
  endPushToTalk();
}

function endPushToTalk() {
  const out = stt.recorder && stt.recorder.mode === 'manual' ? stt.recorder.flush() : null;
  stopListening('ptt');
  if (out) submitUtterance(out.samples, { ptt: true });
  else { voice.status = 'nothing heard — hold 🎤 while you talk'; renderVoice(); }
}

// Backgrounded: give the mic back (iOS takes it anyway, and a hidden page must
// not listen). On return, don't reopen without a tap — iOS often refuses
// capture outside a gesture — say how to resume instead.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (stt.cap) {
      stt.resumeHint = true;
      if (micPress) { micPress = null; endPushToTalk(); return; }
      stopListening('hidden');
    }
    return;
  }
  if (stt.resumeHint) {
    stt.resumeHint = false;
    voice.status = 'mic paused while the page was hidden — tap 🎤 to resume';
    toast('Mic paused while the page was in the background — tap 🎤 to resume', 'ok').close(6000);
    renderVoice();
  }
});

// Where dictation and commands part company.
//
// COMMANDS FIRE ON FINALS ONLY. An interim is a guess the engine is still
// revising: "Sputnik wait" can resolve to "spot the weight", and firing on that
// would cancel a send the user never asked to cancel.
//
// BUT the send timer is frozen on the INTERIM. The two facts that force this:
// the send window is 4 s, and iOS returns a final ~1.9 s after the last word.
// Say "Sputnik, send it" a beat after finishing a sentence and the 4 s timer
// can expire while the command is still being spoken — the draft goes, and the
// command then applies to nothing. So the moment an interim opens with the wake
// word we clear the pending timer and remember it (`commandHold`).
//
// The asymmetry is the whole point, because the two mistakes cost different
// amounts. Acting early on a bad guess is unrecoverable; pausing early on a bad
// guess costs nothing — when the final turns out to be ordinary dictation it
// falls through to addToDraft below, which re-arms the timer from now. The
// worst case for a mis-heard interim is that a send is deferred by the length
// of one utterance.
function handleResult(ev) {
  let interim = '';
  let final = '';
  for (let i = ev.resultIndex; i < ev.results.length; i++) {
    const r = ev.results[i];
    const txt = (r[0] && r[0].transcript) || '';
    if (r.isFinal) final += txt; else interim += txt;
  }
  rec.errors = 0;
  rec.lastError = '';
  bumpIdle();                       // someone's talking; keep the mic open
  const heardFinal = final.trim();
  const heardInterim = interim.trim();
  if (!heardFinal && !heardInterim) return;

  // A pending destructive confirmation owns the next final outright — no wake
  // word needed, because we just asked a direct question. Nothing said while a
  // confirmation is open can reach the agent.
  if (voice.confirm) {
    if (!heardFinal) { voice.line = '🎙 ' + heardInterim; renderVoice(); return; }
    resolveConfirm(heardFinal);
    return;
  }

  if (!heardFinal) {
    if (VoiceCommands.startsWithWake(heardInterim)) {
      holdSendTimer({ pendingFinal: true });
      voice.line = '🎙 ' + heardInterim;
      voice.status = 'command…';
      renderVoice();
      return;                       // an interim is never banked anyway
    }
    showDraft(heardInterim);
    restartSendTimer();
    return;
  }

  const cmd = VoiceCommands.parse(heardFinal);
  if (cmd) { runVoiceCommand(cmd); return; }

  // Not a command after all. If an interim froze the timer, this is where it
  // comes back — restartSendTimer() re-arms the full window from now.
  voice.commandHold = false;
  addToDraft(rec.sessionId, heardFinal);
  restartSendTimer();
}

// ---- dictation draft: accumulate across utterances, send after a silence -----
//
// iOS ends a recognition after every utterance, so a natural pause mid-sentence
// arrives as `onend` + a brand-new recogniser rather than as one continuous
// result. Committing on each final transcript therefore sent half a sentence
// every time the user drew breath. Instead, text accumulates HERE, across
// recogniser instances, and is only sent once SEND_SILENCE_MS passes with
// nothing new heard. A pause extends the window; it never ends the turn.

function addToDraft(sessionId, text) {
  if (!sessionId) return;
  const d = voice.draft;
  if (d && d.sessionId === sessionId) d.text = `${d.text} ${text}`.trim();
  else voice.draft = { sessionId, text, timer: null };
  showDraft('');
}

// The line under the status shows what's banked plus whatever is being said
// right now, so the user can watch their sentence build.
function showDraft(interim) {
  const banked = voice.draft ? voice.draft.text : '';
  const shown = [banked, interim].filter(Boolean).join(' ');
  voice.line = shown ? '🎤 ' + shown : '';
  voice.status = banked ? 'listening — will send when you stop' : 'listening';
  renderVoice();
}

function restartSendTimer() {
  const d = voice.draft;
  if (!d) return;
  clearTimeout(d.timer);
  d.timer = setTimeout(() => sendDraft(), SEND_SILENCE_MS);
}

// Freeze a pending send without touching the draft: the words already banked
// stay banked, and the next thing said appends to them. Used by "Sputnik, wait"
// and — via the interim path — by a command that is still being spoken.
//
// `pendingFinal` marks the second case, where the freeze is provisional and
// something MUST unfreeze it: either the final (in handleResult) or, if the
// recognition dies without producing one, the onend recovery in
// armRecognition(). An explicit "wait" is not provisional and must not be
// undone by onend — hence the distinction.
function holdSendTimer({ pendingFinal } = {}) {
  if (pendingFinal) voice.commandHold = true;
  if (voice.draft) clearTimeout(voice.draft.timer);
}

function cancelDraft() {
  if (!voice.draft) return;
  clearTimeout(voice.draft.timer);
  voice.draft = null;
}

async function sendDraft() {
  const d = voice.draft;
  if (!d || !d.text) return;
  clearTimeout(d.timer);
  voice.draft = null;
  // Close the mic before typing: our own text makes the PTY chatter, and an
  // open mic would also catch the room while the send is in flight.
  stopListening();
  voice.status = 'sending';
  renderVoice();
  const t = await ensureTerminal(d.sessionId);
  if (!t) {
    // Don't lose the words just because the terminal went away.
    openVoiceEditor(d.sessionId, d.text);
    toast('Could not reach that session — text kept below', 'err').close(6000);
    return;
  }
  typeAndSubmit(t, d.text);
  sendBlip();            // the only feedback on send; no spoken read-back
  vlog('sent: ' + d.text.slice(0, 40));
  voice.status = 'sent';
  voice.line = '';
  renderVoice();
  // Don't leave "sent" as the standing label — the next thing to happen is the
  // session going busy, and the strip should read as idle-and-ready by then.
  setTimeout(() => { if (voice.status === 'sent') { voice.status = 'voice ready'; renderVoice(); } }, 4000);
}

// ---- sending ----------------------------------------------------------------

// Voice replies go out over the session's own terminal WebSocket, which only
// exists once the terminal is open in this page — an announcement can easily
// arrive for a session the user hasn't opened, so open it and wait for the
// socket rather than dropping the text.
// Claude Code's TUI treats a large input burst as a *paste*, so a "\r" riding
// along in the same write lands as a newline inside the prompt box instead of
// submitting it. Measured against a live session on this machine: 96 characters
// plus "\r" in one write sat there unsent; the identical text with the "\r" as
// its own write 150 ms later went straight through. Voice transcripts are
// routinely that long, so always send the Enter separately.
const SUBMIT_DELAY_MS = 200;
function typeAndSubmit(t, text) {
  sendInput(t, text);
  setTimeout(() => sendInput(t, '\r'), SUBMIT_DELAY_MS);
}

function ensureTerminal(id) {
  let t = state.open.get(id);
  if (!t) {
    const s = state.sessions.find((x) => x.id === id);
    if (!s || !s.alive) return Promise.resolve(null);
    openTerminal(id, s.title, s.kind);
    t = state.open.get(id);
  }
  if (!t) return Promise.resolve(null);
  if (t.detached) attachSocket(t);   // a voice reply for a terminal that stopped streaming
  if (t.ws && t.ws.readyState === WebSocket.OPEN) return Promise.resolve(t);
  return new Promise((resolve) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (t.ws && t.ws.readyState === WebSocket.OPEN) { clearInterval(poll); resolve(t); }
      else if (Date.now() - started > 5000) { clearInterval(poll); resolve(null); }
    }, 100);
  });
}

function openVoiceEditor(sessionId, text) {
  if (!sessionId) { toast('Open a terminal first', 'err').close(3000); return; }
  voice.editing = { sessionId };
  $('#voice-edit-text').value = text || '';
  voice.line = '';   // the words are in the box now; don't print them twice
  renderVoice();
  setTimeout(() => $('#voice-edit-text').focus(), 50);
}

async function sendVoiceEditor() {
  const ed = voice.editing;
  if (!ed) return;
  const text = $('#voice-edit-text').value.trim();
  voice.editing = null;
  voice.line = '';
  voice.status = text ? 'sent' : 'voice ready';
  renderVoice();
  if (!text) return;
  const t = await ensureTerminal(ed.sessionId);
  if (!t) { toast('That session is gone — nothing sent', 'err').close(5000); return; }
  typeAndSubmit(t, text);
  pumpQueue();  // an announcement may have queued up behind the editor
}

function discardVoiceEditor() {
  voice.editing = null;
  voice.line = '';
  voice.status = 'voice ready';
  renderVoice();
  pumpQueue();
}

// ---- voice commands ---------------------------------------------------------
//
// Say "Sputnik" and the rest of the utterance drives termhub itself instead of
// being typed at the agent. Parsing lives in web/voiceCommands.js (pure, and
// tested by test/voiceCommands.test.js); this half is the part with side
// effects.
//
// Two rules run through everything below:
//
//   NOTHING SILENTLY SUCCEEDS. Every command is acknowledged — a few spoken
//   words, or the blip for the ones where speaking would take longer than the
//   command saved. A command that works without saying so is indistinguishable
//   from one that was never heard, and the user's only recourse is to say it
//   again, which is how you end up killing a session twice.
//
//   NOTHING DESTRUCTIVE HAPPENS ON ONE UTTERANCE. Closing a session or
//   interrupting a running turn asks first, by name, and waits for a spoken
//   yes. Mishearing "close this session" is not a hypothetical, and the work it
//   destroys is not recoverable.

// A command is worth a spoken word or two, not a sentence — these interrupt.
const VOLUME_STEP = 0.2;
const RATE_STEP = 0.15;
const RATE_MIN = 0.7;      // below this it's slurred, not slow
const RATE_MAX = 1.8;      // above this it stops being intelligible on a phone
const VOLUME_MIN = 0.15;   // "quieter" should never reach actual silence
// Long enough to think about whether you meant it, short enough that a
// forgotten confirmation doesn't sit there waiting to eat the next "yes".
const CONFIRM_TIMEOUT_MS = 15000;
// A spoken session list stops being useful well before it stops being long.
const LIST_SPEAK_MAX = 6;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function liveSessions() { return state.sessions.filter((s) => s.alive); }

// A title only has to be long enough to identify the session out loud. A
// session created from the dialog with no title gets one derived from its whole
// command line — including the spliced-in `--session-id <uuid>` — and reading
// forty characters of hex at somebody is not an acknowledgement, it's a
// punishment.
const SPEAK_TITLE_MAX = 40;
function speakableTitle(title) {
  const t = String(title || '').trim();
  if (!t) return 'that session';
  if (t.length <= SPEAK_TITLE_MAX) return t;
  const cut = t.slice(0, SPEAK_TITLE_MAX);
  const space = cut.lastIndexOf(' ');
  return (space > 12 ? cut.slice(0, space) : cut) + '…';
}

// The session a command acts on: whatever you're talking to, else whatever is
// on screen.
function commandTarget() {
  const id = rec.sessionId || state.activeId;
  return state.sessions.find((s) => s.id === id) || null;
}

// Acknowledge, then put the mic back. `speak()` closes the mic (it must — the
// echo guard), so every spoken acknowledgement has to re-open it or the loop
// dead-ends silently.
async function ackCommand(said, { blip, resume = true, sessionId, status } = {}) {
  const target = sessionId || rec.sessionId || state.activeId;
  if (status || said) { voice.status = status || said; renderVoice(); }
  // While muted, an acknowledgement is exactly the announcement the user asked
  // us to stop making — the blip still says "heard you".
  if (blip || voice.muted || !voice.tts.available || !voice.unlocked) sendBlip();
  else await speak(said, { force: true });
  // An announcement can land WHILE an acknowledgement is being spoken;
  // pumpQueue() refuses to start a second drain while audio is playing, so
  // without this it would sit in the queue until the next unrelated event and
  // the user would never hear that Claude finished. drainQueue re-opens the mic
  // itself when it's done, so don't do both.
  if (voice.queue.length && !voice.draft && !voice.confirm) { pumpQueue(); return; }
  if (resume && target) listenFor(target);
  else renderVoice();
}

function runVoiceCommand(cmd) {
  vlog('command: ' + cmd.command + (cmd.arg ? ' ' + cmd.arg : ''));
  voice.commandHold = false;
  voice.line = '';
  switch (cmd.command) {
    case 'wait': return cmdWait();
    case 'send': return cmdSendNow();
    case 'scratch': return cmdScratch();
    case 'nevermind': return cmdNeverMind();
    case 'switch': return cmdSwitch(cmd.arg);
    case 'list': return cmdList();
    case 'new': return cmdNewTerminal(cmd.arg);
    case 'close': return cmdConfirmDestructive('close');
    case 'stop': return cmdConfirmDestructive('stop');
    case 'mute': return cmdMute(true);
    case 'unmute': return cmdMute(false);
    case 'again': return readAgain();
    case 'full': return readAgain({ full: true });
    case 'louder': return cmdVolume(+VOLUME_STEP);
    case 'quieter': return cmdVolume(-VOLUME_STEP);
    case 'slower': return cmdRate(+RATE_STEP);   // bigger step = slower speech
    case 'faster': return cmdRate(-RATE_STEP);
    default:
      // The wake word landed but the rest didn't parse. Say so and drop it:
      // passing a half-heard command through to the agent is the one outcome
      // the wake word exists to prevent.
      return ackCommand("didn't catch that", { status: "didn't catch that" });
  }
}

// ---- turn control ------------------------------------------------------------

function cmdWait() {
  holdSendTimer();
  const banked = voice.draft && voice.draft.text;
  // Trivial and mid-flow: a spoken "holding" would cost more time than the
  // pause it grants. The blip is the acknowledgement.
  ackCommand('', {
    blip: true,
    status: banked ? 'holding — carry on when you\'re ready' : 'holding — listening',
  });
}

function cmdSendNow() {
  if (!voice.draft || !voice.draft.text) {
    ackCommand('nothing to send', { status: 'nothing to send' });
    return;
  }
  // sendDraft() blips and closes the mic itself; the announcement loop reopens
  // it when the agent replies.
  sendDraft();
}

function cmdScratch() {
  cancelDraft();
  voice.line = '';
  ackCommand('', { blip: true, status: 'cleared — still listening' });
}

async function cmdNeverMind() {
  cancelDraft();
  voice.line = '';
  // Spoken rather than blipped: this one closes the mic, and silence plus a
  // dead mic is the exact ambiguity these acknowledgements exist to remove.
  await ackCommand('okay', { resume: false, status: 'mic off' });
  stopListening('off');
}

// ---- session switching -------------------------------------------------------

async function cmdSwitch(name) {
  if (!name) { ackCommand('switch to which session?', { status: 'switch to which?' }); return; }
  const found = VoiceCommands.matchSession(name, liveSessions());
  if (found.kind === 'none') {
    await ackCommand(`I don't have a session called ${name}`, { status: `no session called "${name}"` });
    return;
  }
  if (found.kind === 'ambiguous') {
    // Never guess between two plausible sessions — switching to the wrong one
    // means the next thing dictated goes to the wrong agent.
    const names = found.sessions.map((s) => speakableTitle(s.title)).join(', or ');
    await ackCommand(`Did you mean ${names}?`, { status: 'which one?' });
    return;
  }
  const s = found.session;
  openTerminal(s.id, s.title, s.kind);
  if (isMobile()) closeDrawer();
  await ackCommand(speakableTitle(s.title), { sessionId: s.id, status: `switched to ${s.title}` });
}

function describeSession(s) {
  const state_ = s.busy ? 'working' : 'idle';
  return `${speakableTitle(s.title)}, ${state_}${voice.armed.has(s.id) ? ', armed' : ''}`;
}

async function cmdList() {
  const live = liveSessions();
  if (!live.length) { await ackCommand('nothing is running', { status: 'nothing running' }); return; }
  const shown = live.slice(0, LIST_SPEAK_MAX);
  const rest = live.length - shown.length;
  const body = shown.map(describeSession).join('. ');
  const tail = rest ? ` And ${rest} more.` : '';
  const said = `${live.length} session${live.length === 1 ? '' : 's'}. ${body}.${tail}`;
  voice.line = `🔊 ${said}`;
  // Forced: this is an answer to a question, not an announcement.
  await ackCommand(said, { status: 'listing sessions' });
}

// ---- session lifecycle -------------------------------------------------------

// Turn "dev tools" into a real directory. Speech gives us words, never a path,
// so match those words against places the user actually works — the recents
// list and the working directories of the open sessions — rather than trying to
// reconstruct slashes nobody can dictate.
async function resolveSpokenDir(spoken) {
  const candidates = new Map();   // path -> the name we'll match against
  for (const s of state.sessions) if (s.cwd) candidates.set(s.cwd, s.cwd);
  try {
    for (const p of (await api('/api/recents')).recents || []) candidates.set(p, p);
  } catch { /* no recents endpoint answer — the session cwds may still do it */ }

  // Match on the last path segment, which is what anyone says out loud.
  const rows = [...candidates.keys()].map((p) => ({
    id: p, title: (p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || p),
  }));
  const found = VoiceCommands.matchSession(spoken, rows);
  if (found.kind === 'match') return { path: found.session.id };
  if (found.kind === 'ambiguous') return { ambiguous: found.sessions.map((r) => r.title) };
  return {};
}

async function cmdNewTerminal(where) {
  if (!where) { await ackCommand('a new terminal where?', { status: 'new terminal where?' }); return; }
  const hit = await resolveSpokenDir(where);
  if (hit.ambiguous) {
    await ackCommand(`Did you mean ${hit.ambiguous.join(', or ')}?`, { status: 'which directory?' });
    return;
  }
  if (!hit.path) {
    // Refusing beats opening a Claude session in the wrong tree and having the
    // user find out three instructions later.
    await ackCommand(`I don't know a directory called ${where}`, { status: `no directory "${where}"` });
    return;
  }
  // Name it after the directory. Left untitled, a session takes its name from
  // its whole command line — which for a claude session includes the spliced-in
  // `--session-id <uuid>` — and the user would then have to say that uuid back
  // to switch to it. The directory is what they called it in the first place.
  const title = hit.path.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || hit.path;
  try {
    const session = await api('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cwd: hit.path, command: DEFAULT_COMMAND, title, cols: 80, rows: 24 }),
    });
    await refresh();
    openTerminal(session.id, session.title, session.kind);
    if (isMobile()) closeDrawer();
    await ackCommand(`started ${speakableTitle(session.title)}`, { sessionId: session.id, status: `started ${session.title}` });
  } catch (e) {
    await ackCommand("couldn't start that", { status: 'could not start a terminal: ' + e.message });
  }
}

// ---- destructive commands: ask first -----------------------------------------

// Name what will happen and to what, then stop and wait. The question is spoken
// even when muted: a confirmation you can't hear is a confirmation you can't
// give, and the alternative is a session dying to a mis-heard word.
async function cmdConfirmDestructive(kind) {
  const s = commandTarget();
  if (!s) { await ackCommand('nothing is open', { status: 'nothing to act on' }); return; }
  if (voice.confirm) clearTimeout(voice.confirm.timer);

  const question = kind === 'close'
    ? `Close ${speakableTitle(s.title)}? That kills it. Say yes.`
    : `Interrupt ${speakableTitle(s.title)}? Say yes.`;
  voice.confirm = { kind, sessionId: s.id, title: s.title, timer: null };
  voice.status = kind === 'close' ? `close ${s.title}? say yes` : `interrupt ${s.title}? say yes`;
  voice.line = `❓ ${question}`;
  renderVoice();

  await speak(question, { force: true });
  // Armed only once the question has actually been asked — starting the clock
  // before the audio finishes would spend it talking.
  if (voice.confirm) {
    voice.confirm.timer = setTimeout(() => {
      if (!voice.confirm) return;
      voice.confirm = null;
      ackCommand('', { blip: true, status: 'nothing done' });
    }, CONFIRM_TIMEOUT_MS);
  }
  listenFor(s.id);
}

// Anything that isn't a clear yes cancels. Deliberately ungenerous: the cost of
// a missed yes is saying it again, and the cost of a generous one is a dead
// Claude session.
async function resolveConfirm(said) {
  const c = voice.confirm;
  voice.confirm = null;
  if (!c) return;
  clearTimeout(c.timer);
  voice.line = '';

  if (!VoiceCommands.isAffirmative(said)) {
    await ackCommand('cancelled', { status: 'cancelled — nothing done' });
    return;
  }
  if (c.kind === 'close') {
    await killSession(c.sessionId);
    rec.sessionId = null;   // it's gone; don't keep aiming dictation at it
    await ackCommand(`closed ${speakableTitle(c.title)}`, { sessionId: state.activeId, status: `closed ${c.title}` });
    return;
  }
  await interruptSession(c.sessionId);
  await ackCommand(`stopped ${speakableTitle(c.title)}`, { sessionId: c.sessionId, status: `interrupted ${c.title}` });
}

// "Stop this session" interrupts what the agent is doing without destroying the
// session — Escape is Claude Code's cancel. Twice, spaced, because the first
// one is swallowed while a tool call is settling. Deliberately NOT a kill: if
// the user meant "close it" they can say so next, whereas the reverse mistake
// can't be undone.
async function interruptSession(id) {
  const t = await ensureTerminal(id);
  if (!t) return;
  sendInput(t, '\x1b');
  await new Promise((r) => setTimeout(r, 120));
  sendInput(t, '\x1b');
}

// ---- announcements -----------------------------------------------------------

function cmdMute(on) {
  voice.muted = on;
  if (on) {
    // Dropping whatever is queued is the point — "quiet" that still reads out
    // the backlog isn't quiet.
    voice.queue = [];
    // Blip, obviously: speaking an acknowledgement to "be quiet" is a joke.
    ackCommand('', { blip: true, status: 'muted — still armed' });
  } else {
    ackCommand('announcements on', { status: 'announcements on' });
    pumpQueue();
  }
  renderVoice();
}

// The acknowledgement is spoken AT the new setting, so the change is the
// confirmation — you hear the difference rather than being told about it.
function cmdVolume(delta) {
  voice.volume = clamp(voice.volume + delta, VOLUME_MIN, 1);
  const pct = Math.round(voice.volume * 100);
  const atLimit = voice.volume >= 1 || voice.volume <= VOLUME_MIN;
  ackCommand(atLimit ? (delta > 0 ? 'that is as loud as it goes' : 'that is as quiet as it goes') : 'okay',
    { status: `volume ${pct}%` });
}

function cmdRate(delta) {
  // delta > 0 means "slower", which is a LOWER playback rate.
  voice.rate = clamp(voice.rate - delta, RATE_MIN, RATE_MAX);
  const atLimit = voice.rate <= RATE_MIN || voice.rate >= RATE_MAX;
  ackCommand(atLimit ? 'that is as far as it goes' : 'okay',
    { status: `speed ${voice.rate.toFixed(2)}×` });
}

// ---- arming -----------------------------------------------------------------

// Called from "Enable voice" so that one tap is genuinely all it takes. Only
// Only a session that can actually announce is armed here, so a shell is
// skipped silently rather than reported as a failure — the strip already says
// voice is ready, and there is nothing the user did wrong.
function armActiveSessionForVoice() {
  const id = state.activeId;
  if (!id || voice.armed.has(id)) return;
  const info = state.sessions.find((s) => s.id === id);
  if (!info || !info.canSpeak) return;
  toggleVoiceArm(id, true);
}

async function toggleVoiceArm(id, on) {
  try {
    const r = await api(`/api/sessions/${encodeURIComponent(id)}/voice`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ armed: on }),
    });
    if (r.armed) voice.armed.add(id); else voice.armed.delete(id);
  } catch (e) {
    toast('Could not change announcements: ' + e.message, 'err').close(5000);
    return;
  }
  if (!on) onBusy(id);   // disarming drops anything queued for it, same as busy
  syncSidebar();
  renderVoice();
}

// ---- the voice strip --------------------------------------------------------

// A status other than the resting one ("mic off — …", an error) is news, so it
// shows the strip until the line fade below resets it.
function notice() {
  return !!voice.status && voice.status !== 'voice ready';
}

// A line (what was spoken or heard) fades once nothing live holds it: long
// enough to read, about a third of a second per word, 6-20 s.
let lineFade = { line: '', timer: null };
function scheduleLineFade() {
  const busy = rec.want || voice.playing || !!voice.draft || !!voice.editing
    || !!voice.confirm || stt.pending > 0;
  const text = voice.line || (notice() ? voice.status : '');
  if (!text || busy) {
    if (lineFade.timer) { clearTimeout(lineFade.timer); lineFade.timer = null; }
    lineFade.line = '';
    return;
  }
  if (lineFade.timer && lineFade.line === text) return;
  if (lineFade.timer) clearTimeout(lineFade.timer);
  const words = text.split(/\s+/).length;
  const ms = Math.max(6000, Math.min(20000, words * 330));
  lineFade.line = text;
  lineFade.timer = setTimeout(() => {
    lineFade.timer = null;
    if (voice.line === lineFade.line) voice.line = '';
    else if (voice.status === lineFade.line) voice.status = 'voice ready';
    else return;
    renderVoice();
  }, ms);
}

function renderVoice() {
  if (VOICE_DEBUG) {
    const dbg = document.getElementById('voice-debug');
    if (dbg) dbg.classList.remove('hidden');
  }
  const bar = $('#voice-bar');
  if (!bar) return;
  // The strip is a pop-up, not furniture: it shows while something is live
  // (listening, speaking, a draft, a question) or a line is still fresh, and
  // goes away on its own. Merely having a session armed is not a reason.
  scheduleLineFade();
  const show = rec.want || !!voice.draft || !!voice.editing
    || voice.playing || !!voice.confirm || stt.pending > 0 || !!voice.line || notice();
  bar.classList.toggle('hidden', !show);
  if (!show) return;

  const locked = !voice.unlocked;
  bar.classList.toggle('locked', locked);

  let status;
  if (locked) {
    const n = voice.armed.size;
    status = n
      ? `${n} session${n === 1 ? '' : 's'} armed — audio is locked until you tap`
      : 'audio is locked until you tap';
  } else if (voice.confirm) {
    // A pending confirmation outranks everything: it is the only state where
    // the next word said has consequences.
    status = voice.status || 'say yes to confirm';
  } else if (stt.ptt && stt.cap) {
    status = 'recording — release to send';
  } else if (voice.draft) {
    // showDraft() owns the wording while dictation is accumulating.
    status = voice.status || 'listening';
  } else if (stt.pending) {
    status = 'transcribing…';
  } else if (rec.want) status = voice.status === 'hearing you…' ? voice.status : 'listening…';
  else status = voice.status || 'voice ready';
  // Muting is silent by definition, so the strip is the only place it shows.
  $('#voice-status').textContent = voice.muted && !locked ? `🔇 ${status}` : status;

  $('#voice-unlock').classList.toggle('hidden', !locked);
  $('#voice-off').classList.toggle('hidden', !rec.want);
  $('#voice-again').classList.toggle('hidden', locked || !voice.tts.available || !rec.sessionId);

  const heard = $('#voice-heard');
  heard.textContent = voice.line;
  heard.classList.toggle('hidden', !voice.line);

  $('#voice-edit').classList.toggle('hidden', !voice.editing);

  const mic = $('#mic-key');
  if (mic) mic.classList.toggle('armed', rec.want);
  $('#voice-dot').className =
    locked ? 'locked' : rec.want ? 'listening' : voice.playing ? 'speaking' : 'ready';
  measureChrome();
}

// Toasts sit above the bottom chrome, which is now the key bar *plus* however
// tall the voice strip currently is (it grows an editor). Measured rather than
// guessed, because a toast landing on top of the voice status is at its most
// annoying exactly when both have something to say.
function measureChrome() {
  const bar = $('#voice-bar');
  const keys = $('#keybar');
  const h = (keys ? keys.offsetHeight : 0) + (bar && !bar.classList.contains('hidden') ? bar.offsetHeight : 0);
  document.documentElement.style.setProperty('--chrome-h', h + 'px');
}

function onMicKey() {
  // The press handlers already did this one (push-to-talk, or a tap that
  // turned hands-free) — the click after the release is not a second tap.
  if (Date.now() < swallowClickUntil) return;
  // This tap is a user gesture — the only place the audio unlock can happen —
  // so do it here too rather than making the user find the other button.
  //
  // No warm-up recogniser when the mic tap itself unlocks: listenFor() below
  // starts the real one in the same tick, and two recognisers started
  // back-to-back race — in Chromium the second silently kills the first (it
  // ends with no start and no error), and the warm-up's delayed abort() lands
  // on an engine that is by then the real one's. The real start pays the
  // one-off first-start cost instead, which is the cost the user is asking
  // to pay by tapping 🎤.
  if (!voice.unlocked) enableVoice({ warm: false });
  if (rec.want) { stopListening('off'); return; }
  // Whatever you're looking at is what you're talking to; only fall back to the
  // last-announced session when nothing is open in front of you. Checked before
  // anything else so "open a terminal first" can't shout over a more specific
  // explanation below.
  const target = state.activeId
    || (rec.sessionId && state.sessions.some((s) => s.id === rec.sessionId && s.alive) ? rec.sessionId : null);
  if (!target) { toast('Open a terminal first', 'err').close(3000); return; }
  if (!canListen()) {
    // Neither Web Speech nor getUserMedia, or an insecure origin where neither
    // is exposed. Either way: fall back to typing into the same box a cancelled
    // utterance lands in — same destination, same Enter. On plain HTTP the
    // toast carries the HTTPS address as a link: one tap and the mic works.
    clientLog('mic-unavailable', { reason: SECURE ? 'no-speech-recognition' : 'insecure-context' });
    if (!SECURE) {
      toast(secureHint(), 'err', secureAddr ? { href: secureAddr, label: 'Open the secure address →' } : null).close(15000);
    }
    else toast('This browser has no speech recognition — type it instead', 'err').close(6000);
    openVoiceEditor(target, '');
    return;
  }
  // A tap after fixing the permission is the user asking again — clear the
  // sticky refusal and let the browser answer, rather than making them reload.
  if (rec.denied) { rec.denied = false; toast('Asking for microphone access again…').close(3000); }
  voice.line = '';
  listenFor(target);
}

// ---- /ws/voice --------------------------------------------------------------

// Same reconnect shape as the terminal socket (see connect() above), with one
// deliberate difference: no attempt cap. A terminal socket gives up because its
// session can genuinely be gone; the voice feed belongs to the page, so it
// should still be trying when the laptop comes back from sleep.
function connectVoice() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws/voice`);
  voice.ws = ws;
  ws.onopen = () => {
    voice.attempts = 0;
    clearInterval(voice.pingTimer);
    voice.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, VOICE_PING_MS);
  };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'hello') {
      voice.tts = msg.tts || { available: false, engine: null, voice: '', voices: [] };
      // The server only sends a wake word when TERMHUB_WAKE_WORD overrides the
      // default; web/voiceCommands.js owns the default and its variant list, so
      // there is exactly one place to change it.
      if (msg.wakeWord) VoiceCommands.configure({ wakeWord: msg.wakeWord });
      voice.armed = new Set((msg.sessions || []).filter((s) => s.armed).map((s) => s.id));
      syncSidebar();
      renderVoice();
      catchUpArmed([...voice.armed]);
    } else if (msg.type === 'session-state') {
      // A session went working / waiting on you / limited / exited (sessiond's
      // idle hub): tint its row now — a class flip on one element, no fetch, no
      // rebuild — then redraw the sidebar from the poll.
      setAgentState(msg.sessionId, msg.state);
      refresh();
      refreshIdle();
    } else if (msg.type === 'waiting') onWaiting(msg);
    else if (msg.type === 'busy') onBusy(msg.sessionId);
    else if (msg.type === 'armed') {
      if (msg.armed) voice.armed.add(msg.sessionId); else { voice.armed.delete(msg.sessionId); onBusy(msg.sessionId); }
      syncSidebar();
      renderVoice();
    }
  };
  ws.onclose = () => {
    clearInterval(voice.pingTimer);
    voice.attempts += 1;
    voice.reconnectTimer = setTimeout(connectVoice, Math.min(5000, 400 * voice.attempts));
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ---- drawer (mobile) ------------------------------------------------------

// The drawer is the phone's form of the settings panel that the shared header's
// toggle opens (nav.js). Keep the two in step both ways: the toggle, a tap
// outside, a swipe and a picked session all end up here or in the listener below.
function navSettings(open) {
  const s = window.JarvisNav && window.JarvisNav.settings;
  if (s) s.set(open);
}
function openDrawer() { document.body.classList.add('drawer-open'); navSettings(true); dropKeyboard(); }
function closeDrawer() { document.body.classList.remove('drawer-open'); navSettings(false); }
// The drawer is for picking, not typing: let the terminal's keyboard go, so the
// whole list is on screen instead of half of it under the keys.
function dropKeyboard() {
  const a = document.activeElement;
  if (isMobile() && a && a !== document.body && !$('#sidebar').contains(a)) { try { a.blur(); } catch {} }
}
window.addEventListener('jarvis:settings', (e) => {
  if (isMobile()) {
    document.body.classList.toggle('drawer-open', !!e.detail.open);
    if (e.detail.open) dropKeyboard();
  }
  // On a desktop the terminal changes width as the panel slides; fit it after.
  setTimeout(refitActive, 220);
});

// ---- drawer gestures (phone) ------------------------------------------------
// Swipe in from the left edge to open the session list, swipe it back to close
// — what every phone app with a drawer does, and the ☰ button is a stretch for
// a thumb at the top-left. Capture phase, because the terminal's touch-scroll
// handler stops propagation; once a swipe is recognised as horizontal its moves
// are stopped here so the terminal doesn't also scroll. iOS Safari's own
// back-swipe owns the very edge in a browser tab; as a home-screen app nothing
// else claims it.
const EDGE_PX = 24;       // where an opening swipe may start
const SWIPE_PX = 50;      // how far it must travel
(function wireDrawerSwipe() {
  let sx = 0, sy = 0, mode = null;   // mode: 'open' | 'close' | 'claimed' | null
  document.addEventListener('touchstart', (e) => {
    mode = null;
    if (!isMobile() || e.touches.length !== 1) return;
    const p = e.touches[0];
    sx = p.clientX; sy = p.clientY;
    const open = document.body.classList.contains('drawer-open');
    if (!open && sx <= EDGE_PX) mode = 'open';
    else if (open) mode = 'close';
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!mode || e.touches.length !== 1) return;
    const p = e.touches[0];
    const dx = p.clientX - sx, dy = p.clientY - sy;
    if (mode !== 'claimed') {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 10) { mode = null; return; }  // a scroll
      if (mode === 'open' && dx > SWIPE_PX) { openDrawer(); mode = 'claimed'; }
      else if (mode === 'close' && dx < -SWIPE_PX) { closeDrawer(); mode = 'claimed'; }
    }
    if (mode === 'claimed' || (mode === 'open' && dx > 10)) e.stopPropagation();
  }, { capture: true, passive: true });
  document.addEventListener('touchend', () => { mode = null; }, { capture: true, passive: true });
})();

// ---- misc -----------------------------------------------------------------

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function refitActive() {
  const t = state.open.get(state.activeId);
  if (t) scheduleFit(t);
}

// Nudge the user about Shift-select, but only when it's actually relevant: on
// desktop (Shift-drag is meaningless on touch) and while the active terminal is
// running a full-screen app that has grabbed the mouse, so a plain drag won't
// select text. Dismissing it hides it for good on this browser.
const HINT_DISMISSED = 'termhub-hide-mouse-hint';
function updateMouseHint() {
  const el = $('#mouse-hint');
  if (!el) return;
  let show = false;
  if (!isMobile() && localStorage.getItem(HINT_DISMISSED) !== '1') {
    const t = state.open.get(state.activeId);
    show = !!(t && appWantsMouse(t));
  }
  el.classList.toggle('hidden', !show);
}

// On iOS the on-screen keyboard shrinks the visual viewport but not the layout
// viewport, which pushes the terminal and key bar under the keyboard. Pin the
// app height to the visual viewport so everything stays on-screen and sized right.
// iOS also *pans* the page to bring the focused input into view (offsetTop),
// which carries everything fixed to the layout viewport — the » toggle, the
// drawer — off the top of the screen; --vvtop moves those back. And it often
// leaves the page panned after the keyboard is gone, so with no keyboard up the
// scroll is put back to 0.
function syncViewportHeight() {
  const vv = window.visualViewport;
  const h = vv ? vv.height : window.innerHeight;
  const root = document.documentElement.style;
  root.setProperty('--vvh', h + 'px');
  root.setProperty('--vvtop', Math.max(0, vv ? vv.offsetTop : 0) + 'px');
  const keyboardUp = vv && window.innerHeight - vv.height > 80;
  if (!keyboardUp && (window.scrollY || document.documentElement.scrollTop)) window.scrollTo(0, 0);
  refitActive();
}

function wireEvents() {
  $('#new-term-btn').onclick = () => openDialog();
  cwdCombo = makeCombobox($('#dlg-cwd'), $('#dlg-cwd-list'), { getItems: dirItems, keepOpenOnPick: true });
  cmdCombo = makeCombobox($('#dlg-cmd'), $('#dlg-cmd-list'), { getItems: commandItems, keepOpenOnPick: false });
  // No ✕ of its own: the shared » toggle (nav.js) opens and closes the panel on
  // every page, Run included (plus ☰ in the key bar on a phone).
  $('#scrim').onclick = closeDrawer;
  $('#dlg-cancel').onclick = closeDialog;
  $('#dlg-open').onclick = submitDialog;
  $('#dialog-backdrop').onclick = (e) => { if (e.target.id === 'dialog-backdrop') closeDialog(); };

  // Update is the whole system's, in the shared panel (nav.js); it lands here as
  // #update because termhub owns the checkout and runs the updater.
  const updateFromHash = () => {
    if (location.hash !== '#update') return;
    history.replaceState(null, '', location.pathname + location.search);
    openUpdatePanel();
  };
  window.addEventListener('hashchange', updateFromHash);
  updateFromHash();
  $('#update-close').onclick = closeUpdatePanel;
  $('#update-check').onclick = recheckUpdate;
  $('#update-apply').onclick = applyUpdate;
  $('#update-claude-apply').onclick = applyClaudeUpdate;
  $('#update-backdrop').onclick = (e) => { if (e.target.id === 'update-backdrop') closeUpdatePanel(); };

  $('#power-btn').onclick = openPowerPanel;
  $('#power-cancel').onclick = () => { if (powerWatch) { clearInterval(powerWatch); powerWatch = null; } closePowerPanel(); };
  $('#power-confirm').oninput = syncPowerButtons;
  $('#power-restart').onclick = () => requestRestart('restart');
  $('#power-force').onclick = () => requestRestart('force-restart');
  $('#power-backdrop').onclick = (e) => { if (e.target.id === 'power-backdrop') closePowerPanel(); };

  $('#mouse-hint-dismiss').onclick = () => {
    try { localStorage.setItem(HINT_DISMISSED, '1'); } catch {}
    updateMouseHint();
  };

  $('#menu-key').onclick = () => { if (document.body.classList.contains('drawer-open')) closeDrawer(); else openDrawer(); };
  $('#kbd-key').onclick = () => { const t = state.open.get(state.activeId); if (t) focusTerminal(t); };
  $('#scroll-bottom').onclick = jumpToBottom;
  $('#fit-here').onclick = () => { const t = state.open.get(state.activeId); if (t) { claim(t); focusTerminal(t); } };
  // Plain click (not pointerdown) so iOS counts it as the user gesture the
  // Clipboard API requires before it will hand over clipboard contents. Same
  // for 📎: Safari only opens a file picker from inside a real click.
  $('#paste-key').onclick = doPaste;
  $('#attach-key').onclick = openFilePicker;
  $('#copy-key').onclick = openCopySheet;
  $('#copy-done').onclick = closeCopySheet;
  $('#copy-all').onclick = copyAll;
  $('#copy-selection').onclick = copySelection;
  $('#copy-scope-screen').onclick = () => { copyState.scope = 'screen'; renderCopySheet(); };
  $('#copy-scope-all').onclick = () => { copyState.scope = 'all'; renderCopySheet(); };
  $('#copy-backdrop').onclick = (e) => { if (e.target.id === 'copy-backdrop') closeCopySheet(); };
  // Voice buttons are all plain clicks on purpose: iOS only counts a real click
  // as the gesture that unlocks audio and the microphone.
  $('#mic-key').onclick = onMicKey;
  // Hold to talk (push-to-talk), on the recorded-audio path; see onMicDown.
  $('#mic-key').addEventListener('pointerdown', onMicDown);
  $('#mic-key').addEventListener('pointerup', onMicUp);
  $('#mic-key').addEventListener('pointercancel', onMicUp);
  $('#mic-key').addEventListener('contextmenu', (e) => e.preventDefault());   // long-press menu
  $('#voice-unlock').onclick = enableVoice;
  $('#voice-off').onclick = () => stopListening('off');
  $('#voice-again').onclick = readAgain;
  $('#voice-edit-send').onclick = sendVoiceEditor;
  $('#voice-edit-discard').onclick = discardVoiceEditor;
  $('#file-input').onchange = (e) => onFilesPicked(e.target);
  document.querySelectorAll('#keybar .key[data-key]').forEach((btn) => {
    // Use pointerdown so focus stays on the terminal and the key registers on phones.
    btn.addEventListener('pointerdown', (e) => { e.preventDefault(); handleKey(btn.dataset.key); });
  });

  document.addEventListener('keydown', (e) => {
    const dlgOpen = !$('#dialog-backdrop').classList.contains('hidden');
    if (e.key === 'Escape' && dlgOpen) closeDialog();
    if (e.key === 'Enter' && dlgOpen) submitDialog();
    if (e.key === 'Escape' && !$('#update-backdrop').classList.contains('hidden')) closeUpdatePanel();
    if (e.key === 'Escape' && !$('#power-backdrop').classList.contains('hidden')) closePowerPanel();
    if (e.key === 'Escape' && !$('#copy-backdrop').classList.contains('hidden')) closeCopySheet();
    // Escape is the desktop equivalent of saying "stop" during the undo window.
  });

  window.addEventListener('resize', syncViewportHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncViewportHeight, 200));
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewportHeight);
    window.visualViewport.addEventListener('scroll', syncViewportHeight);
  }
}

// ---- perf overlay ---------------------------------------------------------------
// `?perf=1`, or Ctrl+Alt+Shift+P to toggle. See web/termPerf.js. Nothing runs when off.
const TermPerf = window.TermPerfFactory.create();
function perfTerminals() {
  return [...state.open.values()].map((t) => ({
    id: t.id, title: t.title,
    state: t.detached ? 'detached' : (t.ws && t.ws.readyState === WebSocket.OPEN ? (t.id === state.activeId ? 'front' : 'live') : 'conn'),
  }));
}
if (/[?&]perf=1(&|$)/.test(location.search)) TermPerf.enable({ terminals: perfTerminals });
document.addEventListener('keydown', (e) => {
  if (TermPerf.isShortcut(e)) { e.preventDefault(); TermPerf.toggle({ terminals: perfTerminals }); }
}, true);

// Learn the sessiond host's OS and upload caps once at startup — the OS
// determines which hotkey triggers Claude Code's clipboard-image paste, the caps
// let us reject a too-big file before uploading it (see sendAttachment above).
api('/api/info').then((info) => {
  state.platform = info.platform || '';
  state.limits = info.limits || null;
}).catch(() => {});

// A handle on the live UI for diagnostics — the same instinct as ?voicedebug=1,
// which exists because a phone has no console. `test/mobile/` drives the real UI
// through this rather than through selectors that break for unrelated reasons,
// and it is the only way to ask the page questions ("how many rows does xterm
// think it has?") that no amount of screenshotting can answer. Read-only by
// convention; nothing in app.js reads it back.
window.__termhub = {
  state, voice, rec, stt, openTerminal, refitActive, isMobile,
  appWantsMouse, onAltBuffer, scrollMode, jumpToBottom, focusTerminal,
  terminalText, openCopySheet, closeCopySheet, pasteInto,
};

wireEvents();
syncViewportHeight();
// One voice feed for the whole page (not one per terminal): `waiting` is about
// a session, but the speaker and the microphone belong to the browser.
connectVoice();
renderVoice();
refresh().then(openDeepLink);   // a tapped notification names a session in the hash
// ... and so does a link from Plan or Build once this page is already open (nav.js
// sets the hash on the kept-alive Run frame): open that session then too.
window.addEventListener('hashchange', () => {
  if (/^#session=/.test(location.hash || '')) refresh().then(openDeepLink);
});
setInterval(refresh, 2000); // keep the sidebar "working" status roughly live
// ---- resource strip: this machine's RAM / swap / disk / GPU (GET /api/resources) ----
// Amber past the server's `warn` level, red past `danger` (lib/resources.ts LEVELS).
// A machine whose sessiond predates the route (404) or a signed-out tab just hides it.
function resGb(n) { const g = n / 1024 ** 3; return g >= 100 ? g.toFixed(0) : g.toFixed(1); }
function renderResources(r) {
  const el = $('#res-strip');
  const cells = [];
  const add = (key, lbl, pair, levels, extra) => {
    if (!pair || !pair.total) return;
    const f = Math.min(1, pair.used / pair.total);
    const cls = f >= levels.danger ? 'danger' : f >= levels.warn ? 'warn' : '';
    const tip = `${lbl}: ${resGb(pair.used)} of ${resGb(pair.total)} GB used (${Math.round(f * 100)}%)${extra || ''}`;
    cells.push(`<div class="res-cell ${cls}" data-res="${key}" title="${escapeHtml(tip)}">` +
      `<div class="res-top"><span class="res-lbl">${lbl}</span><span class="res-val">${Math.round(f * 100)}%</span></div>` +
      `<div class="res-bar"><i style="width:${(f * 100).toFixed(1)}%"></i></div></div>`);
  };
  const L = r.levels || {};
  add('mem', 'RAM', r.mem, L.mem || { warn: 0.8, danger: 0.9 });
  add('swap', 'Swap', r.swap, L.swap || { warn: 0.5, danger: 0.75 });
  add('disk', 'Disk', r.disk, L.disk || { warn: 0.85, danger: 0.93 });
  (r.gpus || []).forEach((g, i) => add('gpu' + i, r.gpus.length > 1 ? 'GPU' + i : 'GPU', g, L.gpu || { warn: 0.85, danger: 0.95 },
    `, ${g.name}${g.util != null ? `, ${g.util}% busy` : ''}`));
  el.innerHTML = cells.join('');
  el.hidden = !cells.length;
}
async function refreshResources() {
  try { renderResources(await api('/api/resources')); } catch { $('#res-strip').hidden = true; }
}
refreshResources();
setInterval(refreshResources, 5000);
// ---- subscription limits left: Claude Code and OpenCode Go (GET /pa/api/limits) ----
// One row per subscription: what is LEFT of the 5-hour and weekly allowances (plus
// OpenCode Go's monthly), amber under 25% left, red under 10% or when rate-limited.
// The PA caches each source a minute; no PA (or signed out) hides the strip.
function limitsIn(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resetting now';
  const m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return 'resets in ' + (d ? `${d}d ${h}h` : h ? `${h}h ${m % 60}m` : `${m}m`);
}
const LIMIT_SHORT = { session: '5h', weekly_all: 'Week', weekly: 'Week', monthly: 'Month' };
function limitsRow(name, u) {
  const head = `<span class="limits-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>`;
  if (!u || !u.ok) {
    const why = (u && u.reason) || 'unavailable';
    return `<div class="limits-row">${head}<span class="limits-off" title="${escapeHtml(why)}">${escapeHtml(why)}</span></div>`;
  }
  const cells = (u.meters || []).map((m) => {
    const short = m.kind === 'weekly_scoped' ? (m.model || 'Scoped').split(' ')[0] : (LIMIT_SHORT[m.kind] || m.label);
    const left = Math.max(0, Math.round(100 - m.percent));
    const cls = m.limited || left < 10 ? 'danger' : left < 25 ? 'warn' : '';
    const tip = `${name} ${m.label}: ${left}% left (${m.percent}% used)${m.resets_at ? ', ' + limitsIn(m.resets_at) : ''}${m.limited ? ', rate-limited' : ''}${u.stale ? ' — as of ' + new Date(u.fetched_at).toLocaleTimeString() : ''}`;
    return `<div class="res-cell ${cls}" title="${escapeHtml(tip)}">` +
      `<div class="res-top"><span class="res-lbl">${escapeHtml(short)}</span><span class="res-val">${left}%</span></div>` +
      `<div class="res-bar"><i style="width:${left}%"></i></div></div>`;
  });
  return `<div class="limits-row">${head}${cells.join('')}</div>`;
}
async function refreshLimits() {
  const el = $('#limits-strip');
  try {
    const r = await fetch('/pa/api/limits', { cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    el.innerHTML = limitsRow('Claude', j.claude) + limitsRow('OpenCode Go', j.opencode);
    el.hidden = false;
  } catch { el.hidden = true; }
}
refreshLimits();
setInterval(refreshLimits, 60000);
refreshIdle();
setInterval(refreshIdle, 5000);      // today's totals; the badges tick locally
setInterval(renderIdleBar, 1000);   // in-place text, no sidebar rebuild
beatFocus();
setInterval(beatFocus, 15000);       // "don't buzz me about the tab I'm looking at"
document.addEventListener('visibilitychange', beatFocus);
setInterval(updateMouseHint, 1000); // reflect entering/leaving a full-screen app
backgroundUpdateCheck();
setInterval(backgroundUpdateCheck, UPDATE_POLL_MS); // nudge ~once a day
// Can this machine (or a peer) transcribe? Decides what 🎤 records with.
checkServerStt();
