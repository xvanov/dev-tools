/* The Build board (served as /build-board.js; PLAN.md D30).
 *
 * One card per Build agent run: state, model, cost against its cap, duration,
 * the result, "Open in termhub" and Stop; a timeline with a lane for the main
 * agent and one per subagent (tool calls as ticks, red when one failed; a lane
 * pulses only while its agent works, an ended one is a static bar); the tool
 * calls as steps; and the messages the agent and Jarvis exchanged (notes,
 * asks, replies), an open ask with its reply box. Runs the agents asked about
 * are lifted into "Needs you". Ten runs a page. A second opinion's two runs are
 * grouped under their fused report (BUILD-ENRICHMENT G). Above the runs, "Run
 * sessions": agent sessions opened in termhub by hand (not by Build), observed
 * only, each with the Plan card it works on or an amber "not in plan", and a
 * picker to correct that (GET api/build/sessions, POST api/build/sessions/match;
 * src/build/runSessions.ts), re-read every 15 s.
 *
 * The Loop (PLAN.md D38): a card shows what closes the run (tests + CI, or claims only), its attempts
 * (one row each: state, its checks: claims, local tests, CI with a link, why it failed) and the Loop's
 * state (working, verifying, retrying, blocked, passed, skipped, unverified, handed back). A blocked
 * agent's question is answered on its card like an ask; a Loop handed back is listed in Needs you.
 *
 * Data: GET api/build (src/dashboard/buildBoard.ts), re-read every 5 s while an
 * agent is live, every 30 s otherwise, and at once on an action. Everything an
 * agent wrote is set with textContent only: no HTML sinks. URLs are relative
 * (termhub's /pa/ proxy).
 *
 * The harness parts (docs/native/HARNESS.md) come from build.harness.client.js (window.BuildHarness): the
 * timeline (the Loop lane and one per agent, from run.timeline), Memory & skills and Evals on each card, and
 * the Evals & Loop summary above the runs. Without that file the card falls back to the agent lanes below.
 *
 * The pure half (dur, money, lanes, resultLink, pageCount) is required by
 * test/buildBoard.test.js; the browser gets window.BuildBoard.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BuildBoard = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LIVE = ['starting', 'running', 'waiting', 'idle'];
  // Not ended: also the Loop's verifying (Jarvis checks the work) and blocked (waits for your answer).
  var OPEN = LIVE.concat(['verifying', 'blocked']);
  var PAGE = 10;

  // ---- the pure half ------------------------------------------------------------

  function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }

  /** Milliseconds as "45s", "12m", "1h 05m". */
  function dur(ms) {
    var s = Math.max(0, Math.round(num(ms) / 1000));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.round(s / 60) + 'm';
    var m = Math.round((s % 3600) / 60);
    return Math.floor(s / 3600) + 'h ' + (m < 10 ? '0' : '') + m + 'm';
  }
  function money(n) { return '$' + num(n).toFixed(2); }
  function isLive(run) { return LIVE.indexOf(run.state) >= 0; }
  function isOpen(run) { return OPEN.indexOf(run.state) >= 0; }

  var LOOP_STATES = {
    working: ['working', 's-running'], retrying: ['retrying (fresh agent)', 's-running'], verifying: ['verifying', 's-waiting'],
    blocked: ['blocked: needs you', 's-needs_human'], passed: ['checks passed', 's-done'], skipped: ['passed (tests/CI skipped)', 's-done'],
    unverified: ['unverified', 's-waiting'], 'handed-back': ['handed back to you', 's-failed'], failed: ['failed', 's-failed'], stopped: ['stopped', 's-stopped'],
  };
  /** The Loop's chip: [text, class, title]. */
  function loopChip(loop) {
    if (!loop) return null;
    var st = LOOP_STATES[loop.state] || [loop.state, ''];
    var n = loop.attempts ? loop.attempts.length : 1;
    var text = 'loop: ' + st[0] + (n > 1 || loop.state === 'retrying' ? ' · attempt ' + loop.attempt + '/' + (loop.max_attempts || loop.retries + 1) : '');
    return [text, st[1], 'Closes on: ' + loop.closes_on];
  }
  /** One attempt's checks as short lines {text, cls}: what was checked, what passed, what failed. */
  function attemptLines(a) {
    var out = [];
    var mark = function (ok) { return ok === true ? '✓ ' : ok === false ? '✗ ' : '… '; };
    if (a.kind === 'legacy') out.push({ text: 'unverified: a bare `pa run done` with no structured report', cls: 'warn' });
    if (a.mode === 'skipped') out.push({ text: 'tests/CI skipped: ' + a.skipped_reason, cls: '' });
    (a.claims || []).forEach(function (c) { out.push({ text: mark(c.ok) + c.check + ': ' + c.detail, cls: c.ok ? 'ok' : 'bad' }); });
    if (a.mode === 'code' && a.tests) {
      var t = a.tests.state;
      out.push({ text: (t === 'pass' ? '✓ ' : t === 'fail' || t === 'timeout' ? '✗ ' : t === 'preexisting' || t === 'none' ? '– ' : '… ') + 'local tests: ' + t + (a.tests.commands && a.tests.commands.length ? ' (' + a.tests.commands.map(function (c) { return (c.dir === '.' ? '' : c.dir + ': ') + c.command; }).join('; ') + ')' : '') + (a.tests.note ? ' · ' + a.tests.note : ''), cls: t === 'pass' ? 'ok' : t === 'fail' || t === 'timeout' ? 'bad' : '' });
    }
    if (a.mode === 'code' && a.ci) {
      var c = a.ci.state;
      out.push({ text: (c === 'pass' ? '✓ ' : c === 'fail' || c === 'error' ? '✗ ' : c === 'none' ? '– ' : '… ') + 'CI: ' + c + (a.ci.failed && a.ci.failed.length ? ' (' + a.ci.failed.join(', ') + ')' : '') + (a.ci.note ? ' · ' + a.ci.note : ''), cls: c === 'pass' ? 'ok' : c === 'fail' || c === 'error' ? 'bad' : '', url: a.ci.url || null });
    }
    (a.notes || []).forEach(function (n) { out.push({ text: 'note: ' + n, cls: '' }); });
    return out;
  }

  /** How long a run took, or has taken so far, without the time it was parked waiting on you (the wall-clock cap ignores it too). */
  function elapsed(run, now) {
    var t0 = Date.parse(run.started_at);
    var t1 = run.ended_at ? Date.parse(run.ended_at) : Date.parse(now) || Date.now();
    return Number.isFinite(t0) ? Math.max(0, t1 - t0 - num(run.waited_ms)) : 0;
  }

  /**
   * The decisions form's answers: per question the typed text, else the picked option, from a draft
   * {<id>: {opt, text}}; unanswered questions are left out. Returns {answers, missing: [ids]}.
   */
  function decisionAnswers(questions, draft) {
    var answers = {}; var missing = [];
    (questions || []).forEach(function (q) {
      var d = (draft && draft[q.id]) || {};
      var text = String(d.text || '').trim();
      var v = (q.allowFree !== false && text) ? text : (d.opt || '');
      if (v) answers[q.id] = v; else missing.push(q.id);
    });
    return { answers: answers, missing: missing };
  }

  /** A result that is a URL becomes a link; a path or a sentence stays text. */
  function resultLink(text) {
    var m = /^https?:\/\/\S+$/.exec(String(text || '').trim());
    return m ? m[0] : null;
  }

  function pageCount(total, size) { return Math.max(1, Math.ceil(num(total) / (size || PAGE))); }

  /** The profile eval's table rows (api/build/eval `profiles`): text cells, pass rate as "passed/scored pct%", "-" where unknown. */
  function evalRows(profiles) {
    return (profiles || []).map(function (p) {
      var wall = p.median_wall_s == null ? null : num(p.median_wall_s);
      return {
        profile: String(p.profile),
        n: String(num(p.n)),
        pass: p.pass_rate == null ? '-' : num(p.passed) + '/' + num(p.scored) + ' ' + Math.round(num(p.pass_rate) * 100) + '%',
        cost: p.median_cost_usd == null ? '-' : money(p.median_cost_usd),
        wall: wall == null ? '-' : wall >= 90 ? Math.round(wall / 60) + 'm' : Math.round(wall) + 's'
      };
    });
  }

  /**
   * The timeline: one lane per agent on a shared time axis from the run's
   * start to its end (or now). A lane's bar runs from its agent's first line to
   * its last (to now while it works); each tool call is a tick at its time.
   * Percentages of the axis; `live` lanes pulse, the rest are static.
   */
  function lanes(run, now) {
    var t0 = Date.parse(run.started_at);
    var t1 = run.ended_at ? Date.parse(run.ended_at) : Date.parse(now) || Date.now();
    var agents = run.agents || [];
    agents.forEach(function (a) {
      var s = Date.parse(a.started_at); var e = Date.parse(a.ended_at);
      if (Number.isFinite(s) && s < t0) t0 = s;
      if (Number.isFinite(e) && e > t1) t1 = e;
    });
    var span = Math.max(1, t1 - t0);
    var pct = function (t) { return Math.min(100, Math.max(0, ((t - t0) / span) * 100)); };
    return {
      t0: t0, t1: t1,
      lanes: agents.map(function (a) {
        var s = Date.parse(a.started_at);
        var e = a.state === 'running' ? t1 : Date.parse(a.ended_at);
        var left = Number.isFinite(s) ? pct(s) : 0;
        var right = Number.isFinite(e) ? pct(e) : left;
        return {
          id: a.id,
          label: a.kind === 'main' ? 'main' : (a.type || 'subagent') + (a.description ? ': ' + a.description : ''),
          live: a.state === 'running' && isLive(run),
          failed: a.errors > 0,
          left: left, width: Math.max(0.8, right - left),
          ticks: (a.calls || []).map(function (c) {
            var at = Date.parse(c.at);
            return { pct: Number.isFinite(at) ? pct(at) : left, name: c.name, ok: c.ok, args: c.args };
          }),
        };
      }),
    };
  }

  /** Needs-you asks first, then live runs, then the rest, each newest first. */
  function order(runs) {
    var rank = function (r) { return r.messages.some(function (m) { return (m.kind === 'ask' || m.kind === 'blocked') && !m.answered; }) ? 0 : isOpen(r) ? 1 : 2; };
    return runs.slice().sort(function (a, b) { return rank(a) - rank(b) || b.id - a.id; });
  }

  /**
   * The board's items in order: a second opinion's runs (their `second_opinion` group) become ONE item
   * {group, runs (side a first), fused, expected} at the place of its first run; every other run stays {run}.
   */
  function grouped(runs) {
    var seen = {}; var items = [];
    order(runs).forEach(function (r) {
      var so = r.second_opinion;
      if (!so || !so.group) { items.push({ run: r }); return; }
      var g = seen[so.group];
      if (!g) { g = seen[so.group] = { group: so.group, runs: [], fused: so.fused || null, expected: so.runs ? so.runs.length : 1 }; items.push(g); }
      g.runs.push(r);
    });
    items.forEach(function (it) { if (it.runs) it.runs.sort(function (a, b) { return String(a.second_opinion.side).localeCompare(String(b.second_opinion.side)); }); });
    return nest(items);
  }

  /**
   * Run trees (D42): a run whose parent is on this page goes under the parent's card (item.children, oldest first),
   * at any depth; a run whose parent is on another page stays where it is (its card says whose child it is).
   */
  function nest(items) {
    var byId = {};
    items.forEach(function (it) { if (it.run) { it.children = []; byId[it.run.id] = it; } });
    var parentOf = function (it) { return it.run && it.run.tree && it.run.tree.parent != null ? byId[it.run.tree.parent] : null; };
    var out = [];
    items.forEach(function (it) {
      var p = parentOf(it);
      // never under itself or its own descendant (a loop in bad data)
      for (var q = p; q; q = parentOf(q)) if (q === it) { p = null; break; }
      if (p) p.children.push(it); else out.push(it);
    });
    Object.keys(byId).forEach(function (k) { byId[k].children.sort(function (a, b) { return a.run.id - b.run.id; }); });
    return out;
  }

  /** A run's tree chips: [text, title] pairs (whose child it is; its children and the tree's budget). */
  function treeChips(t) {
    if (!t) return [];
    var out = [];
    if (t.parent != null) out.push(['child of #' + t.parent + ' · depth ' + t.depth + '/' + t.max_depth, 'Started by Build run #' + t.parent + '; its done report goes back to it']);
    if (t.children && t.children.length) {
      var open = t.children.filter(function (c) { return OPEN.indexOf(c.state) >= 0; }).length;
      out.push([t.children.length + ' child run' + (t.children.length > 1 ? 's' : '') + (open ? ' (' + open + ' working)' : ''), t.children.map(function (c) { return '#' + c.id + ' ' + c.state; }).join(', ')]);
    }
    if (t.parent == null && t.budget) out.push(['tree ' + money(t.budget.spent_usd) + ' / ' + money(t.budget.cap_usd), 'The whole tree shares this budget (' + (t.budget.own_cap ? 'the root run\'s own cost cap' : 'set with pa run budget') + '); ' + money(t.budget.reserved_usd) + ' held by working children, ' + money(t.budget.left_usd) + ' left']);
    return out;
  }

  /** An ISO reset time as "resets in 2h 10m" (minutes under an hour, days over 48 h), "" when unknown or past. */
  function resetsIn(iso, now) {
    var t = Date.parse(iso);
    var n = now == null ? Date.now() : (typeof now === 'number' ? now : Date.parse(now));
    if (!Number.isFinite(t) || !Number.isFinite(n) || t <= n) return '';
    var min = Math.max(1, Math.round((t - n) / 60000));
    if (min < 60) return 'resets in ' + min + 'm';
    if (min < 48 * 60) { var h = Math.floor(min / 60); var m = min % 60; return 'resets in ' + h + 'h' + (m ? ' ' + m + 'm' : ''); }
    return 'resets in ' + Math.round(min / 1440) + 'd';
  }

  /** One meter's drawing facts, pure: width 0-100, a severity class, its text, and whether the selected model is this meter's. */
  function meterView(m, selectedModel, now) {
    var p = num(m && m.percent);
    var sev = m && (m.severity === 'critical' || m.severity === 'warning') ? m.severity : (p >= 90 ? 'critical' : p >= 75 ? 'warning' : 'normal');
    var scoped = Boolean(m && m.model);
    return {
      label: String((m && m.label) || ''),
      width: Math.max(0, Math.min(100, p)),
      severity: sev,
      text: Math.round(p) + '%',
      reset: resetsIn(m && m.resets_at, now),
      // "Fable", "Claude Fable 5.1": any distinctive word of the scope's model in the selected one.
      highlight: scoped && String(m.model).toLowerCase().split(/[^a-z]+/).some(function (w) { return w.length >= 4 && w !== 'claude' && String(selectedModel || '').toLowerCase().indexOf(w) >= 0; }),
    };
  }

  /** Extra usage, pure: "$250.00 used of $250.00 (100%)", a severity and a bar width. */
  function extraView(x) {
    var p = num(x && x.percent);
    if (x && x.percent == null && num(x.limit_usd) > 0) p = num(x.used_usd) / num(x.limit_usd) * 100;
    return {
      text: money(x && x.used_usd) + ' used of ' + money(x && x.limit_usd) + ' (' + Math.round(p) + '%)',
      severity: p >= 90 ? 'critical' : p >= 75 ? 'warning' : 'normal',
      width: Math.max(0, Math.min(100, p)),
    };
  }

  /** The header's one-line summary: the 5-hour and weekly meters as [{label, text, severity}] (empty when unknown). */
  /** The Local model panel, pure: its headline, its small lines, and the button (verb null: nothing to press). */
  function localView(s) {
    var text = { up: s.busy ? 'Running, busy' : 'Running', stopped: 'Off', starting: 'Loading, about a minute', stopping: 'Stopping' }[s.state] || s.state;
    var lines = [s.model];
    if (s.state === 'up' && s.tokPerSec) lines.push('last reply ' + s.tokPerSec + ' tok/s');
    if (s.paused.length) lines.push('Paused while it runs: ' + s.paused.join(', '));
    if (s.state === 'stopped') lines.push('Starting it pauses voice, audio capture, dictation and Ollama.');
    if (s.error) lines.push('Last error: ' + s.error);
    var verb = s.state === 'up' ? 'stop' : s.state === 'stopped' ? 'start' : null;
    return { text: text, lines: lines, verb: verb, label: verb === 'stop' ? 'Stop' : verb === 'start' ? 'Start' : 'Working…' };
  }
  function usageSummary(u) {
    var out = [];
    if (!u || !u.ok) return out;
    [['session', '5h'], ['weekly_all', 'week']].forEach(function (k) {
      var m = (u.meters || []).filter(function (x) { return x && x.kind === k[0]; })[0];
      if (!m) return;
      var v = meterView(m, '', null);
      out.push({ label: k[1], text: v.text, severity: v.severity });
    });
    return out;
  }

  /**
   * A Run session's Plan match as a chip: {text, cls, title}. Not in plan is amber; a card is "plan #12";
   * not judged yet is plain. The title says who decided (rule, model, by hand) and why.
   */
  function sessionVerdict(x) {
    var v = (x && x.verdict) || {};
    var by = v.source === 'manual' ? 'set by hand' : v.source === 'rule' ? 'matched by a rule' : v.source === 'model' ? 'matched by the plan-match model' + (v.confidence != null ? ' (' + Math.round(num(v.confidence) * 100) + '% sure)' : '') : '';
    var why = [by, v.reason].filter(Boolean).join(': ');
    if (v.state === 'planned' && v.card) return { text: 'plan #' + v.card.id, cls: 'rs-planned', title: why };
    if (v.state === 'unplanned') return { text: 'not in plan', cls: 'rs-unplanned', title: why };
    return { text: 'not judged yet', cls: '', title: why || 'the worker has not looked at this session yet' };
  }

  /** Run sessions in board order: not in plan first, then not judged, then planned; working ones first within each. */
  function sessionOrder(list) {
    var rank = function (x) { var s = x.verdict && x.verdict.state; return s === 'unplanned' ? 0 : s === 'planned' ? 2 : 1; };
    return (list || []).slice().sort(function (a, b) { return rank(a) - rank(b) || (b.working ? 1 : 0) - (a.working ? 1 : 0) || String(a.title).localeCompare(String(b.title)); });
  }

  /** The correction picker's value for a session: 'auto' (no correction), 'none' (marked not in plan) or a card id. */
  function matchValue(x) {
    var v = (x && x.verdict) || {};
    if (v.source !== 'manual') return 'auto';
    return v.card ? String(v.card.id) : 'none';
  }

  var pure = { sessionVerdict: sessionVerdict, sessionOrder: sessionOrder, matchValue: matchValue, extraView: extraView, usageSummary: usageSummary, localView: localView, resetsIn: resetsIn, meterView: meterView, dur: dur, money: money, elapsed: elapsed, decisionAnswers: decisionAnswers, resultLink: resultLink, pageCount: pageCount, evalRows: evalRows, lanes: lanes, order: order, grouped: grouped, isLive: isLive, isOpen: isOpen, loopChip: loopChip, attemptLines: attemptLines, nest: nest, treeChips: treeChips, PAGE: PAGE };
  if (typeof document === 'undefined') return pure;

  // ---- the browser half ------------------------------------------------------------

  var PAGE_TOKEN = (function () {
    var m = document.querySelector('meta[name="pa-page"]');
    var t = m ? m.getAttribute('content') : '';
    if (m) m.remove();
    return t;
  })();

  function el(tag, props) {
    var n = document.createElement(tag);
    var p = props || {};
    Object.keys(p).forEach(function (k) {
      if (k === 'class') n.className = p[k];
      else if (k === 'text') n.textContent = p[k];
      else if (k.indexOf('on') === 0) n.addEventListener(k.slice(2), p[k]);
      else if (p[k] != null) n.setAttribute(k, p[k]);
    });
    for (var i = 2; i < arguments.length; i++) {
      var kid = arguments[i];
      if (kid == null || kid === false) continue;
      // a list of nodes (asks, tree chips) is its items
      if (Array.isArray(kid)) kid.forEach(function (k) { if (k != null && k !== false) n.append(k); });
      else n.append(kid);
    }
    return n;
  }
  function chip(text, cls, title) { return el('span', { class: 'chip ' + (cls || ''), title: title || null, text: text }); }
  function clock(iso) {
    var d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  }
  function toast(text) {
    var t = document.getElementById('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { t.classList.remove('show'); }, 5000);
  }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PA': '1', 'X-PA-Page': PAGE_TOKEN },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (d) {
        if (!res.ok) throw Object.assign(new Error(d.error || res.statusText), { status: res.status, data: d });
        return d;
      });
    });
  }

  var state = { data: null, page: 1, timer: null, open: {}, usage: null, usageTimer: null, drafts: {}, sessions: null, sessionsTimer: null };
  // The harness parts (build.harness.client.js): timeline, Memory & skills, Evals.
  var H = typeof window !== 'undefined' && window.BuildHarness ? window.BuildHarness : null;
  function hctx() { return { el: el, open: state.open, draw: draw, live: isLive }; }

  // The subscription limits (api/factory/usage, cached a minute server side; stale numbers say so): bars by severity, the Fable one lit when Fable is the chosen model.
  function drawUsage() {
    var box = document.getElementById('usage');
    if (!box) return;
    var u = state.usage;
    if (!u || !u.ok) {
      box.replaceChildren(el('div', { class: 'meta', text: u ? 'limits unavailable' : 'limits…', title: u && u.reason ? u.reason : null }));
      return;
    }
    var sel = document.querySelector('#newform select[name="model"]');
    var rows = (u.meters || []).map(function (m) {
      var v = meterView(m, sel ? sel.value : '', new Date().toISOString());
      return el('div', { class: 'meter sev-' + v.severity + (v.highlight ? ' hot' : '') },
        el('div', { class: 'mh' }, el('span', { text: v.label }), el('b', { text: v.text })),
        el('div', { class: 'bar' }, el('i', { style: 'width:' + v.width + '%' })),
        v.reset ? el('div', { class: 'meta', text: v.reset }) : null);
    });
    var x = u.extra;
    if (x && x.limit_usd != null) {
      var xv = extraView(x);
      rows.push(el('div', { class: 'meter sev-' + xv.severity },
        el('div', { class: 'mh' }, el('span', { text: 'Extra usage' }), el('b', { text: xv.text })),
        el('div', { class: 'bar' }, el('i', { style: 'width:' + xv.width + '%' }))));
    }
    if (u.stale) rows.push(el('div', { class: 'meta', text: 'as of ' + new Date(u.fetched_at).toLocaleTimeString() + ' · ' + (u.reason || 'refresh failed') }));
    box.replaceChildren.apply(box, rows.length ? rows : [el('div', { class: 'meta', text: 'limits unavailable' })]);
  }
  // The same numbers on one line above the board, where the » drawer need not be opened.
  function drawUsageLine() {
    var line = document.getElementById('usageline');
    if (!line) return;
    var parts = usageSummary(state.usage);
    line.hidden = !parts.length;
    line.replaceChildren.apply(line, [el('span', { class: 'meta', text: 'Limits' })].concat(parts.map(function (p) {
      return el('span', { class: 'chip sev-' + p.severity }, p.label + ' ', el('b', { text: p.text }));
    })));
  }
  function loadUsage() {
    clearTimeout(state.usageTimer);
    return fetch('api/factory/usage').then(function (r) { return r.json(); }).then(function (d) { state.usage = d; drawUsage(); drawUsageLine(); })
      .catch(function () { state.usage = { ok: false }; drawUsage(); drawUsageLine(); })
      .then(function () { state.usageTimer = setTimeout(loadUsage, 30000); });
  }

  // The profile eval's table (pa eval build): shown once there are trials; textContent only.
  function loadEval() {
    var sec = document.getElementById('evalsec');
    var box = document.getElementById('evalbox');
    if (!sec || !box) return Promise.resolve();
    return fetch('api/build/eval').then(function (r) { return r.json(); }).then(function (d) {
      var rows = evalRows(d.profiles);
      sec.hidden = !rows.length;
      if (!rows.length) return;
      var th = function (t, c) { return el('th', { class: c || '', text: t }); };
      var td = function (t, c) { return el('td', { class: c || '', text: t }); };
      var table = el('table', {}, el('tr', {}, th('profile'), th('n', 'num'), th('pass', 'num'), th('cost', 'num'), th('time', 'num')));
      rows.forEach(function (r) { table.append(el('tr', {}, td(r.profile), td(r.n, 'num'), td(r.pass, 'num'), td(r.cost, 'num'), td(r.wall, 'num'))); });
      box.replaceChildren(table);
    }).catch(function () { /* the table is optional */ });
  }

  // The local coding model (api/local-model): shown only where it is installed. Polled faster while it starts or stops.
  function drawLocal(s) {
    var sec = document.getElementById('localmodel');
    var box = document.getElementById('localmodelbox');
    if (!sec || !box) return;
    sec.hidden = !s.installed;
    if (!s.installed) return;
    var v = localView(s);
    var btn = el('button', { class: v.verb === 'start' ? 'primary' : '', type: 'button', text: v.label });
    btn.disabled = !v.verb;
    btn.addEventListener('click', function () {
      btn.disabled = true;
      post('api/local-model/' + v.verb).then(drawLocal).catch(function (e) { toast(e.message); }).then(loadLocal);
    });
    box.replaceChildren.apply(box, [el('div', {}, el('b', { text: v.text }))].concat(v.lines.map(function (l) { return el('div', { class: 'meta', text: l }); })).concat([el('div', { class: 'row' }, btn)]));
  }
  function loadLocal() {
    clearTimeout(state.localTimer);
    var wait = 30000;
    return fetch('api/local-model').then(function (r) { return r.json(); }).then(function (s) {
      if (s.state === 'starting' || s.state === 'stopping') wait = 3000;
      drawLocal(s);
    }).catch(function () { /* the panel is optional */ })
      .then(function () { state.localTimer = setTimeout(loadLocal, wait); });
  }

  function load() {
    return fetch('api/build?page=' + state.page + '&limit=' + PAGE).then(function (r) { return r.json(); }).then(function (d) {
      state.data = d;
      draw();
      var up = document.getElementById('updated');
      if (up) up.textContent = 'updated ' + clock(d.now) + ' · ' + d.live + ' live of ' + d.total;
      schedule();
    }).catch(function (e) {
      var up = document.getElementById('updated');
      if (up) { up.textContent = 'could not load: ' + e.message; up.classList.add('bad'); }
      schedule();
    });
  }
  function schedule() {
    clearTimeout(state.timer);
    var live = state.data && state.data.live > 0;
    state.timer = setTimeout(load, live ? 5000 : 30000);
  }

  // A redraw rebuilds the cards: not while you are typing in one (or have a picker open).
  function typing() {
    var a = document.activeElement;
    return a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.tagName === 'SELECT') && document.getElementById('board').contains(a);
  }

  // Run sessions (api/build/sessions): read every 15 s; the board redraws with them.
  function loadSessions() {
    clearTimeout(state.sessionsTimer);
    return fetch('api/build/sessions').then(function (r) { return r.json(); }).then(function (d) { state.sessions = d; draw(); })
      .catch(function () { /* the section is optional */ })
      .then(function () { state.sessionsTimer = setTimeout(loadSessions, 15000); });
  }

  function sessionRow(x, cards) {
    var v = sessionVerdict(x);
    var c = x.verdict && x.verdict.card;
    var k = function (n) { return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : Math.round(n / 1000) + 'k'; };
    var pick = el('select', { 'aria-label': 'Plan card for session ' + x.title, class: 'replyin rspick' },
      el('option', { value: 'auto', text: 'Automatic match' }),
      el('option', { value: 'none', text: 'Not in plan' }));
    var known = {};
    (cards || []).forEach(function (cd) { known[cd.id] = true; pick.append(el('option', { value: String(cd.id), text: '#' + cd.id + ' ' + cd.title })); });
    if (c && !known[c.id]) pick.append(el('option', { value: String(c.id), text: '#' + c.id + ' ' + (c.title || '') + (c.status && c.status !== 'open' ? ' (' + c.status + ')' : '') }));
    pick.value = matchValue(x);
    pick.addEventListener('change', function () {
      var val = pick.value;
      var body = { machine: x.machine, session: x.id };
      if (val === 'auto') body.auto = true; else if (val === 'none') body.unplanned = true; else body.card = Number(val);
      pick.disabled = true;
      post('api/build/sessions/match', body).then(function () { toast(val === 'auto' ? 'back to the automatic match' : val === 'none' ? 'marked not in plan' : 'linked to card #' + val); pick.blur(); return loadSessions(); })
        .catch(function (e) { toast(e.message); }).then(function () { pick.disabled = false; });
    });
    var auto = x.auto ? (x.auto.card ? 'automatic: plan #' + x.auto.card.id : 'automatic: ' + (x.auto.state === 'unplanned' ? 'not in plan' : 'not judged yet')) : null;
    return el('article', { class: 'job rs' + (v.cls === 'rs-unplanned' ? ' rs-off' : ''), id: 'rs-' + x.machine + '-' + x.id },
      el('div', { class: 't', text: x.title || x.cwd }),
      el('div', { class: 'chips' },
        chip(v.text, v.cls, v.title),
        chip(x.working ? 'working' : (x.last_activity_at ? 'idle since ' + clock(x.last_activity_at) : 'idle'), x.working ? 's-running' : ''),
        chip(x.harness, 'mono'),
        x.model ? chip(x.model, 'mono') : null,
        x.cost_usd != null ? (x.cost_is === 'real'
          ? chip(money(x.cost_usd), 'mono', 'What the provider charged (opencode), as termhub reports it')
          : chip(money(x.cost_usd) + ' notional', 'mono', 'What this would cost at API prices; the subscription is not billed per session')) : null,
        x.context && x.context.pct != null ? chip(Math.round(x.context.pct) + '% context', 'mono', k(x.context.tokens) + (x.context.window ? ' of ' + k(x.context.window) : '') + ' tokens') : null,
        chip(x.machine, 'mono', 'The machine whose termhub runs it')),
      el('div', { class: 'meta mono', text: x.cwd }),
      c ? el('div', { class: 'why result' }, 'Plan card: ', el('a', { href: './#card-' + c.id, text: '#' + c.id + (c.title ? ' ' + c.title : '') }), c.status && c.status !== 'open' ? ' (' + c.status + ')' : '') : null,
      x.verdict && x.verdict.reason ? el('div', { class: 'why', text: (x.verdict.source === 'manual' ? 'By hand' : x.verdict.source === 'rule' ? 'Rule' : x.verdict.source === 'model' ? 'Model' : 'Not judged') + ': ' + x.verdict.reason + (auto ? ' · ' + auto : '') }) : null,
      el('div', { class: 'actions' },
        x.url ? el('a', { class: 'btn', href: x.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open in termhub' }) : null,
        pick));
  }

  function sessionsSection() {
    var d = state.sessions;
    if (!d || (!(d.sessions || []).length && !(d.errors || []).length)) return null;
    var list = sessionOrder(d.sessions);
    var off = list.filter(function (x) { return x.verdict && x.verdict.state === 'unplanned'; }).length;
    return el.apply(null, ['section', { class: 'runsessions', id: 'runsessions' },
      el('h2', {}, 'Run sessions', el('span', { class: 'n', text: String(list.length) }), off ? el('span', { class: 'chip rs-unplanned', text: off + ' not in plan' }) : null),
      el('div', { class: 'meta', text: 'Agent sessions opened in termhub by hand. Observed only: Build does not stop, steer or cap them.' })]
      .concat(list.map(function (x) { return sessionRow(x, d.cards); }),
        (d.errors || []).map(function (e) { return el('div', { class: 'meta bad', text: e.machine + ' did not answer: ' + e.error }); })));
  }

  function act(button, fn, done) {
    button.addEventListener('click', function () {
      button.disabled = true;
      fn().then(function (r) { if (done) toast(done(r)); return load(); }).catch(function (e) { toast(e.message); }).then(function () { button.disabled = false; });
    });
  }

  // A questionnaire's stored answer ({"answers":{id: text}, "text"?}) as one line; a plain answer is itself.
  function answerText(a) {
    try {
      var j = JSON.parse(a);
      if (j && j.answers) return Object.keys(j.answers).map(function (k) { return k + ': ' + j.answers[k]; }).concat(j.text ? [j.text] : []).join(' · ') || '(no answers)';
    } catch (e) { /* plain text */ }
    return a;
  }

  function msgRow(m) {
    var who = m.from === 'agent' ? 'agent' : 'Jarvis';
    var kind = m.kind === 'ask' ? (m.answered ? 'asked' : 'asks') : m.kind === 'blocked' ? (m.answered ? 'was blocked' : 'is blocked') : m.kind === 'send' ? 'typed' : m.kind === 'reply' ? 'replied' : m.kind === 'done' ? 'done' : m.kind === 'gate' ? 'checked' : 'note';
    return el('li', { class: 'msg k-' + m.kind },
      el('span', { class: 'meta', text: clock(m.at) + ' · ' + who + ' ' + kind }),
      el('div', { class: 'mt', text: m.text }),
      m.answer ? el('div', { class: 'mt ans', text: '→ ' + answerText(m.answer) }) : null);
  }

  // One queued Decisions card per run with an open questionnaire: each question answered by a click on an option
  // or typed text, one Submit sends them all in one reply. Drafts survive the board's redraws.
  function decisionsForm(n) {
    var draft = state.drafts[n.id] = state.drafts[n.id] || {};
    var submit = el('button', { type: 'button', class: 'primary', text: 'Submit answers' });
    var rows = n.questions.map(function (q) {
      var d = draft[q.id] = draft[q.id] || { opt: '', text: '' };
      var group = 'q' + n.id + '-' + q.id;
      var opts = (q.options || []).map(function (o) {
        var radio = el('input', { type: 'radio', name: group, value: o });
        radio.checked = d.opt === o;
        radio.addEventListener('change', function () { d.opt = o; });
        return el('label', { class: 'opt' }, radio, el('span', { text: ' ' + o }));
      });
      var free = q.allowFree !== false ? el('input', { type: 'text', class: 'replyin', placeholder: opts.length ? 'or type your own' : 'Your answer', 'aria-label': q.text, value: d.text || '' }) : null;
      if (free) {
        free.addEventListener('input', function () { d.text = free.value; });
        free.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit.click(); });
      }
      return el.apply(null, ['div', { class: 'dq' }, el('div', { class: 'mt', text: q.text })].concat(opts, [free]));
    });
    act(submit, function () {
      var r = decisionAnswers(n.questions, draft);
      if (!Object.keys(r.answers).length) return Promise.reject(new Error('answer at least one question'));
      return post('api/build/' + n.run + '/reply', { answers: r.answers, ask: n.id }).then(function (x) { delete state.drafts[n.id]; return x; });
    }, function () { return 'answers sent to run #' + n.run; });
    return el.apply(null, ['div', { class: 'job decisions' },
      el('div', { class: 't', text: '#' + n.run + ' ' + n.task }),
      el('div', { class: 'why', text: n.questions.length + ' decision' + (n.questions.length === 1 ? '' : 's') + ' · an unanswered question is left to the agent’s safest default' })].concat(rows, [submit]));
  }

  function askBox(run, ask) {
    if (ask.questions) return el('div', { class: 'askbox' }, el('div', { class: 'mt', text: ask.text }), el('div', { class: 'meta', text: 'Answer these under Needs you, at the top of the board.' }));
    var input = el('input', { type: 'text', placeholder: 'Answer ' + 'the agent', 'aria-label': 'Answer to run ' + run.id, class: 'replyin' });
    var btn = el('button', { type: 'button', class: 'primary', text: 'Reply' });
    act(btn, function () { return post('api/build/' + run.id + '/reply', { text: input.value }); }, function () { return 'answered run #' + run.id; });
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') btn.click(); });
    return el('div', { class: 'askbox' }, el('div', { class: 'mt', text: ask.text }), el('div', { class: 'row' }, input, btn));
  }

  function timeline(run, now) {
    var L = lanes(run, now);
    if (!L.lanes.length) return null;
    return el.apply(null, ['div', { class: 'trace' }].concat(L.lanes.map(function (l) {
      var bar = el('div', { class: 'blk' + (l.live ? ' running' : '') + (l.failed ? ' failed' : ''), style: 'left:' + l.left + '%;width:' + l.width + '%', title: l.label });
      var ticks = l.ticks.map(function (t) {
        return el('i', { class: 'tick' + (t.ok === false ? ' err' : ''), style: 'left:' + t.pct + '%', title: t.name + (t.args ? ': ' + t.args : '') });
      });
      return el('div', { class: 'lane' }, el('div', { class: 'lname', text: l.label, title: l.label }), el.apply(null, ['div', { class: 'track' }, bar].concat(ticks)));
    })));
  }

  function steps(run) {
    var rows = [];
    (run.agents || []).forEach(function (a) {
      (a.calls || []).forEach(function (c) { rows.push({ a: a, c: c }); });
    });
    rows.sort(function (x, y) { return String(x.c.at).localeCompare(String(y.c.at)); });
    if (!rows.length) return null;
    var shown = rows.slice(-60).reverse();
    var d = el('details', { class: 'calls' }, el('summary', { text: run.calls_total + ' tool calls' }));
    if (state.open[run.id + ':calls']) d.setAttribute('open', '');
    d.addEventListener('toggle', function () { state.open[run.id + ':calls'] = d.open; });
    d.append(el.apply(null, ['ul', { class: 'steps' }].concat(shown.map(function (r) {
      return el('li', { class: r.c.ok === false ? 'err' : '' },
        el('span', { class: 'tres ' + (r.c.ok === false ? 'err' : r.c.ok ? 'ok' : 'pending'), text: r.c.ok === false ? '✗' : r.c.ok ? '✓' : '…' }),
        el('span', { class: 'tname', text: r.c.name }),
        el('span', { class: 'targ', text: r.c.args, title: r.c.args }),
        r.a.kind === 'subagent' ? el('span', { class: 'chip', text: r.a.type || 'sub' }) : null,
        el('span', { class: 'meta', text: clock(r.c.at) + (r.c.ms != null ? ' · ' + dur(r.c.ms) : '') }));
    }))));
    return d;
  }

  // Tokens in the run's context right now against its model's window (src/build/track.ts WINDOWS).
  function ctxMeter(run) {
    var c = run.context;
    if (!c || !c.window || !c.tokens) return null;
    var k = function (n) { return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : Math.round(n / 1000) + 'k'; };
    var cls = c.pct >= 90 ? ' crit' : c.pct >= 70 ? ' warn' : '';
    return el('div', { class: 'ctx' + cls, title: 'Tokens in context at the last model message, against the model’s window (' + (c.model || 'model unknown') + ')' },
      el('span', { text: 'context ' + k(c.tokens) + ' / ' + k(c.window) + ' (' + c.pct + '%)' + (c.compactions && c.compactions.length ? ' · compacted ' + c.compactions.length + '×' : '') }),
      el('span', { class: 'ctxbar' }, el('i', { style: 'width:' + Math.min(100, c.pct) + '%' })));
  }

  // The core four as observed (src/build/coreFour.ts, D34): what the model actually got — the
  // system prompt verbatim, the offered tools as TypeScript, model/effort/speed per request,
  // what fills the context. Read from the run's termhub when opened; view only (the profile
  // decides what a run launches with).
  function loadCoreFour(id) {
    state.cf = state.cf || {};
    if (state.cf[id] && state.cf[id].loading) return;
    state.cf[id] = Object.assign({}, state.cf[id], { loading: true });
    var json = function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); };
    fetch('api/build/' + id + '/core-four').then(json).then(function (v) {
      var main = v.capture && v.capture.main;
      var had = state.cf[id] && state.cf[id].main;
      if (!main || (had && had.variant === main)) return { v: v, main: had || null };
      return fetch('api/build/' + id + '/core-four?variant=' + encodeURIComponent(main)).then(json).then(function (m) { return { v: v, main: m }; });
    }).then(function (r) { state.cf[id] = { at: Date.now(), v: r.v, main: r.main }; }, function (e) { state.cf[id] = { at: Date.now(), error: e.message }; })
      .then(draw);
  }
  function coreFour(run) {
    var key = run.id + ':cf';
    var d = el('details', { class: 'calls cf hp' }, el('summary', { text: 'Core four (per call) · context, model, prompt, tools' }));
    var c = state.cf && state.cf[run.id];
    if (state.open[key]) {
      d.setAttribute('open', '');
      if (!c || (!c.loading && Date.now() - c.at > (isLive(run) ? 15000 : 600000))) loadCoreFour(run.id);
    }
    d.addEventListener('toggle', function () { state.open[key] = d.open; if (d.open) loadCoreFour(run.id); });
    if (!c || (!c.v && !c.error)) { d.append(el('div', { class: 'meta', text: 'Loading…' })); return d; }
    if (c.error) { d.append(el('div', { class: 'meta', text: 'Not available: ' + c.error })); return d; }
    var v = c.v, cap = v.capture, t = v.transcript, last = cap && cap.last, m = c.main;
    var k = function (n) { n = Number(n) || 0; return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n); };
    var rows = [];
    rows.push(['model', ((last && last.model) || (t && t.model) || run.model) + ' · effort ' + ((last && last.effort) || run.effort || '—') + ' · thinking ' + ((last && last.thinking) || '—')]);
    if (cap) rows.push(['requests', cap.count + ' captured' + (cap.tps ? ' · ' + cap.tps + ' tok/s avg' : '') + ' · ' + cap.variants.length + ' agent variant' + (cap.variants.length === 1 ? '' : 's')]);
    if (t) rows.push(['context', k(t.context.tokens) + ' / ' + k(t.context.window) + ' (' + t.context.pct + '%) · ' + t.compactions.length + ' compaction' + (t.compactions.length === 1 ? '' : 's')]);
    if (last && last.chars && last.context) {
      var ch = last.chars, tot = ch.system + ch.tools + ch.messages || 1;
      rows.push(['fills it', 'system ≈' + k(last.context * ch.system / tot) + ' · tools ≈' + k(last.context * ch.tools / tot) + ' · messages ≈' + k(last.context * ch.messages / tot) + ' (estimated from size)']);
    }
    d.append(el.apply(null, ['dl', { class: 'cfkv' }].concat([].concat.apply([], rows.map(function (r) { return [el('dt', { text: r[0] }), el('dd', { text: r[1] })]; })))));
    if (!m) { d.append(el('div', { class: 'meta', text: 'Prompt and tools not captured: the run\'s termhub did not record them (started before capture, or TERMHUB_CORE_FOUR=off).' })); return d; }
    var used = (t && t.tools) || {};
    d.append(el.apply(null, ['div', { class: 'cfchips' }].concat(m.tool_names.map(function (n) {
      return el('span', { class: 'chip mono' + (used[n] ? ' cfused' : ''), text: n + (used[n] ? ' ×' + used[n] : '') });
    }))));
    var sub = function (name, label, text) {
      var x = el('details', { class: 'calls' }, el('summary', { text: label }), el('pre', { class: 'cfpre', text: text }));
      if (state.open[key + name]) x.setAttribute('open', '');
      x.addEventListener('toggle', function () { state.open[key + name] = x.open; });
      return x;
    };
    d.append(sub(':p', 'system prompt · ' + m.system_chars.toLocaleString() + ' chars · ≈' + k(m.system_tokens_est) + ' tokens', m.system));
    d.append(sub(':t', 'tools as TypeScript · ' + m.tool_names.length + ' offered · ≈' + k(m.tools_tokens_est) + ' tokens', m.tools_ts));
    return d;
  }

  // The newest tool-call sentences, oldest first; the last one is what the agent is doing now.
  function summaries(run) {
    var s = run.summaries || [];
    if (!s.length) return null;
    return el.apply(null, ['ul', { class: 'sums', 'aria-label': 'What the agent has been doing' }].concat(s.map(function (x) {
      return el('li', {}, el('span', { class: 'meta', text: clock(x.at) }), el('span', { text: x.text }));
    })));
  }

  // The Loop (D38): what closes the run, then one block per attempt with its checks. Open while it is not settled.
  function loopBox(run) {
    var loop = run.loop;
    if (!loop || !loop.attempts) return null;
    var key = run.id + ':loop';
    var settled = ['passed', 'skipped', 'stopped'].indexOf(loop.state) >= 0;
    var d = el('details', { class: 'calls loopbox' }, el('summary', { text: 'loop · closes on ' + loop.closes_on + (loop.attempts.length > 1 ? ' · ' + loop.attempts.length + ' attempts, ' + money(loop.total_cost_usd) + ' in all' : '') }));
    if (state.open[key] === true || (state.open[key] === undefined && !settled)) d.setAttribute('open', '');
    d.addEventListener('toggle', function () { state.open[key] = d.open; });
    loop.attempts.forEach(function (a) {
      var head = el('div', { class: 'meta' + (a.run === run.id ? ' cur' : '') }, el('a', { href: '#run-' + a.run, text: 'attempt ' + a.attempt + ' · #' + a.run }), el('span', { text: ' · ' + a.state + ' · ' + money(a.cost_usd) + (a.kind ? ' · report: ' + a.kind : '') }));
      var lines = attemptLines(a).map(function (l) {
        return el('li', { class: l.cls }, el('span', { text: l.text }), l.url ? el('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer', text: ' checks' }) : null);
      });
      var tail = a.verdict === 'fail' && a.tests && a.tests.tail && (a.tests.state === 'fail' || a.tests.state === 'timeout') ? el('pre', { class: 'cfpre', text: a.tests.tail }) : null;
      var citail = a.verdict === 'fail' && a.ci && a.ci.tail ? el('pre', { class: 'cfpre', text: a.ci.tail }) : null;
      d.append(el.apply(null, ['div', { class: 'attempt' }, head, el.apply(null, ['ul', { class: 'checks' }].concat(lines)), tail, citail]));
    });
    return d;
  }

  function card(run, now) {
    var live = isLive(run);
    var open = run.messages.filter(function (m) { return (m.kind === 'ask' || m.kind === 'blocked') && !m.answered; });
    var cap = run.cost_cap_usd ? ' / ' + money(run.cost_cap_usd) : '';
    var link = resultLink(run.result);
    var sendIn = el('input', { type: 'text', placeholder: 'Type into its session', 'aria-label': 'Message to run ' + run.id, class: 'replyin' });
    var sendBtn = el('button', { type: 'button', text: 'Send' });
    act(sendBtn, function () { return post('api/build/' + run.id + '/send', { text: sendIn.value }); }, function () { return 'sent to run #' + run.id; });
    sendIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') sendBtn.click(); });
    var stop = el('button', { type: 'button', class: 'danger', text: 'Stop' });
    act(stop, function () { return post('api/build/' + run.id + '/stop', {}); }, function () { return 'run #' + run.id + ' stopped'; });
    var subs = (run.agents || []).filter(function (a) { return a.kind === 'subagent'; }).length;
    return el('article', { class: 'job run s-' + run.state + (open.length ? ' needs' : ''), id: 'run-' + run.id },
      el('div', { class: 't' }, el('span', { class: 'mono', text: '#' + run.id + ' ' }), el('span', { text: run.task })),
      el('div', { class: 'chips' },
        chip(open.length ? 'needs you' : run.state, open.length ? 's-needs_human' : 's-' + run.state),
        run.origin ? chip(run.origin, '', 'Started by a routine on its schedule; the result waits for your review') : null,
        (function () { var c = loopChip(run.loop); return c ? chip(c[0], c[1], c[2]) : null; })(),
        treeChips(run.tree).map(function (c) { return chip(c[0], 'mono', c[1]); }),
        chip(run.model, 'mono'),
        run.harness === 'opencode' ? chip('opencode', 'mono', 'Runs in opencode, not Claude Code (an opencode model or model-stack tier)') : null,
        run.harness === 'opencode'
          ? chip(money(run.cost_usd) + cap, 'mono', 'What the provider charged, as opencode reports it')
          : chip(money(run.cost_usd) + cap + ' notional', 'mono', 'What this would cost at API prices; the subscription is not billed per run'),
        chip(dur(elapsed(run, now)) + (run.wall_cap_min ? ' / ' + dur(run.wall_cap_min * 60000) : ''), 'mono'),
        chip(Math.round((run.tokens.in + run.tokens.out + run.tokens.cache_read + run.tokens.cache_write) / 1000) + 'k tokens', 'mono',
          'in ' + run.tokens.in + ' · out ' + run.tokens.out + ' · cache read ' + run.tokens.cache_read + ' · cache write ' + run.tokens.cache_write),
        subs ? chip(subs + ' subagent' + (subs > 1 ? 's' : ''), 'mono') : null,
        run.branch ? chip(run.branch, 'mono') : null),
      ctxMeter(run),
      summaries(run),
      run.result ? el('div', { class: 'why result' }, 'Result: ', link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: link }) : el('span', { text: run.result })) : null,
      run.error ? el('div', { class: 'why err', text: run.error }) : null,
      el('div', { class: 'actions' },
        run.url ? el('a', { class: 'btn', href: run.url, target: '_blank', rel: 'noopener noreferrer', text: 'Open in termhub' }) : null,
        isOpen(run) ? stop : null),
      open.map(function (a) { return askBox(run, a); }),
      loopBox(run),
      H && run.timeline ? H.timeline(run, hctx()) : timeline(run, now),
      steps(run),
      coreFour(run),
      H ? H.memory(run, hctx()) : null,
      H ? H.evals(run, hctx()) : null,
      run.messages.length ? el.apply(null, ['ul', { class: 'msgs' }].concat(run.messages.map(msgRow))) : null,
      live ? el('div', { class: 'row' }, sendIn, sendBtn) : null);
  }

  // A run and, indented under it, the runs it started (D42), at any depth.
  function treeCard(it, now) {
    var c = card(it.run, now);
    if (it.children && it.children.length) c.append(el.apply(null, ['div', { class: 'treekids', 'aria-label': 'Runs started by #' + it.run.id }].concat(it.children.map(function (k) { return treeCard(k, now); }))));
    return c;
  }

  // A second opinion: both runs under the fused report (agreements, disagreements, what only each saw). Text only.
  function groupCard(g, now) {
    var first = g.runs[0];
    var live = g.runs.some(isLive);
    var f = g.fused;
    var status = f ? (f.partial ? 'fused (partial)' : 'fused') : live ? 'waiting for both runs' : 'fusing';
    var out = [
      el('div', { class: 't' }, el('span', { class: 'mono', text: 'Second opinion · ' }), el('span', { text: first.task })),
      el('div', { class: 'chips' },
        chip(status, f ? (f.partial ? 's-waiting' : 's-done') : 's-running'),
        chip(g.runs.map(function (r) { return String(r.second_opinion.side || '?').toUpperCase() + ' #' + r.id + ' ' + r.model; }).join(' vs '), 'mono'),
        g.runs.length < g.expected ? chip((g.expected - g.runs.length) + ' run on another page', '') : null,
        f && f.model ? chip('fused by ' + f.model, 'mono') : null)
    ];
    if (f && f.note) out.push(el('div', { class: 'why err', text: f.note }));
    if (f) {
      var d = el('details', { class: 'fusedbox' }, el('summary', { text: 'Fused report' }));
      if (state.open[g.group + ':fused'] !== false) d.setAttribute('open', '');
      d.addEventListener('toggle', function () { state.open[g.group + ':fused'] = d.open; });
      d.append(el('pre', { class: 'fused', text: f.text }));
      out.push(d);
    }
    return el.apply(null, ['article', { class: 'sogroup', id: 'group-' + g.group }].concat(out, g.runs.map(function (r) { return card(r, now); })));
  }

  function pager(total) {
    var pages = pageCount(total, PAGE);
    if (pages < 2) return null;
    function go(n) { return function () { state.page = n; load(); }; }
    var kids = [el('button', { type: 'button', class: 'linkish', text: 'Prev', disabled: state.page > 1 ? null : 'disabled', onclick: go(state.page - 1) })];
    for (var n = 1; n <= pages; n++) {
      kids.push(el('button', { type: 'button', class: 'linkish' + (n === state.page ? ' cur' : ''), text: String(n), 'aria-current': n === state.page ? 'page' : null, onclick: go(n) }));
    }
    kids.push(el('button', { type: 'button', class: 'linkish', text: 'Next', disabled: state.page < pages ? null : 'disabled', onclick: go(state.page + 1) }));
    return el.apply(null, ['nav', { class: 'bpager', 'aria-label': 'Pages' }].concat(kids));
  }

  function draw() {
    var d = state.data;
    if (!d || typing()) return;
    var board = document.getElementById('board');
    var runs = grouped(d.runs);
    var needs = d.needs_you || [];
    // replaceChildren(null) would write the text "null"; drop the absent sections.
    board.replaceChildren.apply(board, [
      needs.length ? el.apply(null, ['section', { class: 'needs_you' }, el('h2', {}, 'Needs you', el('span', { class: 'n', text: String(needs.length) }))].concat(needs.map(function (n) {
        if (n.kind === 'decisions' && n.questions) return decisionsForm(n);
        var tag = n.kind === 'idle' ? ' (idle) ' : n.kind === 'blocked' ? ' (blocked) ' : n.kind === 'handed-back' ? ' (handed back) ' : ' ';
        return el('div', { class: 'job' + (n.kind === 'handed-back' ? ' handedback' : '') }, el('div', { class: 't', text: '#' + n.run + tag + n.task }), el('div', { class: 'why' + (n.kind === 'handed-back' ? ' err' : ''), text: n.question }),
          el('a', { class: 'btn', href: '#run-' + n.run, text: n.kind === 'idle' || n.kind === 'handed-back' ? 'Look at its card' : 'Answer on its card' }));
      }))) : null,
      sessionsSection(),
      H ? H.summarySection(hctx()) : null,
      el.apply(null, ['section', { class: 'runsec' }, el('h2', {}, 'Agents', el('span', { class: 'n', text: String(d.total) }))].concat(
        runs.length ? runs.map(function (it) { return it.group ? groupCard(it, d.now) : treeCard(it, d.now); }) : [el('div', { class: 'empty', text: 'No agent runs yet. Do on a Plan card starts one.' })])),
      pager(d.total)].filter(function (n) { return n != null; }));
    var spend = document.getElementById('spend');
    if (spend) spend.replaceChildren.apply(spend, [
      el('div', { class: 'stat' }, el('b', { text: String(d.live) }), el('span', { text: 'live agents' })),
      // Never one sum: opencode runs cost real provider money, Claude runs a notional API-price meter on the subscription.
      d.today_real_usd > 0 ? el('div', { class: 'stat' }, el('b', { text: money(d.today_real_usd) }), el('span', { text: 'real (opencode), last 24 h' })) : null,
      el('div', { class: 'stat' }, el('b', { text: money(d.today_notional_usd) }), el('span', { text: 'notional (Claude), last 24 h' }))].filter(Boolean));
  }

  // The New run form: a task with no card.
  var form = document.getElementById('newform');
  if (form) {
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var hint = document.getElementById('newhint');
      var f = new FormData(form);
      var body = { task: String(f.get('task') || ''), model: String(f.get('model') || 'sonnet'), repo: String(f.get('repo') || '') || null };
      hint.textContent = 'starting…';
      post('api/build/runs', body).then(function (r) {
        hint.textContent = '';
        form.reset();
        toast(r.route === 'goal' ? 'Claude session open' + (r.model ? ' on ' + r.model : '') + ': it is in Run' : 'run #' + r.id + ' started on ' + r.model);
        return load();
      }).catch(function (e) { hint.textContent = e.message; });
    });
  }

  var modelSel = document.querySelector('#newform select[name="model"]');
  if (modelSel) modelSel.addEventListener('change', drawUsage);

  load();
  loadSessions();
  loadUsage();
  loadEval();
  loadLocal();
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { load(); loadSessions(); loadUsage(); loadEval(); loadLocal(); } });
  window.addEventListener('focus', loadUsage);
  return Object.assign({ load: load }, pure);
});
