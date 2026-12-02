/* The harness parts on the Build board (served as /build-harness.js, before build-board.js; docs/native/HARNESS.md).
 *
 * Jarvis names the control plane around a model in three parts, and each Build card shows them:
 *   Core four (per call)            context, model, prompt, tools (build.board.client.js, from termhub)
 *   Memory & skills (between calls)  memory files and skills that reached the agent, and what Jarvis put in its
 *                                    prompt (GET api/build/<id>/memory, src/build/memorySkills.ts)
 *   Evals & Loop (after calls)       the grading signals: the Loop's gate, second opinion, replays
 *                                    (run.evals, src/build/evals.ts), and the board's per-recipe summary
 *                                    (GET api/build/evals)
 * plus the run's timeline: the Loop lane and one lane per agent (run.timeline, src/build/timeline.ts), marks
 * bucketed server side; hover, focus or tap a mark to read it.
 *
 * Everything an agent or a file wrote goes in with textContent. The pure half (rateText, summaryRows,
 * recipeLine, memoryRows) is required by test/buildHarness.test.js; the browser gets window.BuildHarness.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BuildHarness = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- the pure half ------------------------------------------------------------

  function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }
  /** A rate as "60% (6/10)", "–" when nothing counted. */
  function rateText(part, whole) {
    if (!num(whole)) return '–';
    return Math.round((num(part) / num(whole)) * 100) + '% (' + num(part) + '/' + num(whole) + ')';
  }

  /** The Evals summary's table rows (api/build/evals `profiles`, then `total`): text cells. */
  function summaryRows(s) {
    if (!s || !s.profiles) return [];
    var row = function (p, total) {
      return {
        recipe: total ? 'all recipes' : String(p.profile),
        total: Boolean(total),
        loops: String(num(p.loops)) + (p.open ? ' (' + p.open + ' open)' : ''),
        first: rateText(p.first_try, p.gated),
        after: String(num(p.after_retry)),
        retries: String(num(p.retries)),
        back: String(num(p.handed_back)),
        unchecked: String(num(p.skipped) + num(p.unverified)),
        replay: p.replay && p.replay.scored ? rateText(p.replay.passed, p.replay.scored) : '–',
        cost: '$' + num(p.cost_usd).toFixed(2),
        hot: num(p.handed_back) > 0 ? 'bad' : p.gated && num(p.first_try) / num(p.gated) < 0.5 ? 'warn' : '',
      };
    };
    var out = s.profiles.map(function (p) { return row(p, false); });
    if (s.profiles.length > 1) out.push(row(s.total, true));
    return out;
  }

  /** A card's line about its recipe from the summary: "feature: first try passes 60% (6/10) · 2 handed back · last 30 days". */
  function recipeLine(profile, s) {
    if (!s || !s.profiles) return null;
    var p = s.profiles.filter(function (x) { return x.profile === (profile || '(no profile)'); })[0];
    if (!p || !p.loops) return null;
    return (profile || 'no profile') + ': first try passes ' + rateText(p.first_try, p.gated) + ' · ' + num(p.retries) + ' retr' + (num(p.retries) === 1 ? 'y' : 'ies') + ' · ' + num(p.handed_back) + ' handed back · ' + num(p.loops) + ' loop' + (num(p.loops) === 1 ? '' : 's') + ', last ' + s.days + ' days';
  }

  var HOW = { loaded: 'loaded at start', nested: 'loaded when it touched that folder', read: 'read by the agent', 'system prompt': 'in the system prompt' };
  function k(n) { n = num(n); return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n); }
  /** A memory view's files as rows {path, kind, how, size}. */
  function memoryRows(m) {
    return ((m && m.files) || []).map(function (f) {
      return { path: String(f.path), kind: String(f.kind), how: HOW[f.how] || String(f.how), size: f.chars == null ? 'size unknown' : num(f.chars).toLocaleString('en') + ' chars ≈' + k(f.tokens_est) + ' tokens' };
    });
  }

  var pure = { rateText: rateText, summaryRows: summaryRows, recipeLine: recipeLine, memoryRows: memoryRows };
  if (typeof document === 'undefined') return pure;

  // ---- the browser half ------------------------------------------------------------

  var cache = { memory: {}, summary: null, summaryDays: 30, summaryAt: 0, loading: false };

  function clock(iso) {
    var d = new Date(iso);
    return Number.isFinite(d.getTime()) ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function span(ms) {
    var m = Math.round(Math.max(0, ms) / 60000);
    return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + (m % 60 < 10 ? '0' : '') + (m % 60) + 'm';
  }

  // A details block that remembers whether it is open across redraws (the board's state.open).
  function block(c, key, cls, label, openByDefault) {
    var d = c.el('details', { class: 'calls hp ' + (cls || '') }, c.el('summary', {}, label));
    if (c.open[key] === true || (c.open[key] === undefined && openByDefault)) d.setAttribute('open', '');
    d.addEventListener('toggle', function () { c.open[key] = d.open; if (d.open && d.onopen) d.onopen(); });
    return d;
  }

  // ---- the timeline ----
  function timeline(run, c) {
    var T = run.timeline;
    if (!T || !T.lanes || !T.lanes.length) return null;
    var t0 = Date.parse(T.t0), t1 = Date.parse(T.t1);
    var info = c.el('div', { class: 'tlinfo', 'aria-live': 'polite', text: 'Hover or tap a mark to see what it is.' });
    var show = function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t) info.textContent = t.getAttribute('data-tip');
    };
    var lanes = T.lanes.map(function (l) {
      var track = c.el('div', { class: 'track tl-' + l.kind });
      l.segs.forEach(function (s) {
        track.append(c.el('i', { class: 'seg ' + s.cls + (l.live && /\b(agent|work)\b/.test(s.cls) && s.l + s.w >= 99 ? ' running' : ''), style: 'left:' + s.l + '%;width:' + s.w + '%', 'data-tip': s.tip, title: s.tip }));
      });
      l.marks.forEach(function (m) {
        track.append(c.el('i', { class: 'mk ' + m.cls + (m.n > 1 ? ' many' : ''), style: 'left:' + m.p + '%', 'data-tip': m.tip, title: m.tip, tabindex: '0', role: 'button', 'aria-label': m.tip }));
      });
      return c.el('div', { class: 'lane' + (l.kind === 'loop' ? ' looplane' : '') }, c.el('div', { class: 'lname', text: l.label, title: l.label }), track);
    });
    var box = c.el.apply(null, ['div', { class: 'trace tl' },
      c.el('div', { class: 'tlhead' },
        c.el('span', { class: 'meta', text: clock(T.t0) + ' → ' + (T.live ? 'now' : clock(T.t1)) + ' · ' + span(t1 - t0) + (T.attempts > 1 ? ' · ' + T.attempts + ' attempts in sequence' : '') }),
        c.el('span', { class: 'tlkey' },
          c.el('span', { class: 'k work' }, 'working'), c.el('span', { class: 'k verify' }, 'verifying'), c.el('span', { class: 'k block' }, 'blocked'),
          c.el('span', { class: 'k call' }, 'tool call'), c.el('span', { class: 'k bad' }, 'failed'), c.el('span', { class: 'k compact' }, 'compaction')))]
      .concat(lanes, [info]));
    box.addEventListener('mouseover', show);
    box.addEventListener('focusin', show);
    box.addEventListener('click', show);
    return box;
  }

  // ---- Memory & skills (between calls) ----
  function loadMemory(id, c) {
    var m = cache.memory[id];
    if (m && m.loading) return;
    cache.memory[id] = Object.assign({}, m, { loading: true });
    fetch('api/build/' + id + '/memory').then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); })
      .then(function (v) { cache.memory[id] = { at: Date.now(), v: v }; }, function (e) { cache.memory[id] = { at: Date.now(), error: e.message }; })
      .then(c.draw);
  }
  function memory(run, c) {
    var key = run.id + ':mem';
    var d = block(c, key, 'membox', 'Memory & skills (between calls) · files and skills that reached the agent', false);
    var m = cache.memory[run.id];
    // A redraw re-creates an open block, which fires its toggle again: load only what is missing or stale.
    var stale = function () { var x = cache.memory[run.id]; return !x || (!x.loading && Date.now() - x.at > (c.live(run) ? 30000 : 600000)); };
    d.onopen = function () { if (stale()) loadMemory(run.id, c); };
    if (c.open[key] && stale()) loadMemory(run.id, c);
    if (!m || (!m.v && !m.error)) { d.append(c.el('div', { class: 'meta', text: 'Loading…' })); return d; }
    if (m.error) { d.append(c.el('div', { class: 'meta', text: 'Not available: ' + m.error })); return d; }
    var v = m.v, h = v.harness;
    if (h) {
      var rows = memoryRows(h);
      d.append(c.el('div', { class: 'meta', text: rows.length + ' memory file' + (rows.length === 1 ? '' : 's') + (h.loaded_tokens_est ? ' · ≈' + k(h.loaded_tokens_est) + ' tokens in the context' : '') + (v.source === 'archive' ? ' · from the run folder' : '') }));
      if (rows.length) d.append(c.el.apply(null, ['ul', { class: 'memlist' }].concat(rows.map(function (r) {
        return c.el('li', {}, c.el('span', { class: 'chip' }, r.kind), c.el('span', { class: 'mono mp', text: r.path, title: r.path }), c.el('span', { class: 'meta', text: r.how + ' · ' + r.size }));
      }))));
      (h.written || []).forEach(function (w) { d.append(c.el('div', { class: 'why', text: 'Wrote memory: ' + w.path + ' (' + w.tool + (w.count > 1 ? ' ×' + w.count : '') + ')' })); });
      var sk = h.skills || { available: [], invoked: [] };
      var chips = c.el('div', { class: 'cfchips' }, c.el('span', { class: 'meta', text: 'Skills: ' + sk.available.length + ' offered, ' + sk.invoked.length + ' used ' }));
      sk.invoked.forEach(function (x) { chips.append(c.el('span', { class: 'chip mono cfused', text: x.name + (x.count > 1 ? ' ×' + x.count : '') })); });
      sk.available.filter(function (n) { return !sk.invoked.some(function (x) { return x.name === n; }); }).forEach(function (n) { chips.append(c.el('span', { class: 'chip mono', text: n })); });
      d.append(chips);
    } else d.append(c.el('div', { class: 'meta', text: v.note || 'No memory view.' }));
    if (v.jarvis) {
      d.append(c.el('div', { class: 'meta', text: 'From Jarvis, in its first prompt (' + num(v.jarvis.chars).toLocaleString('en') + ' chars ≈' + k(v.jarvis.tokens_est) + ' tokens):' }));
      d.append(c.el.apply(null, ['ul', { class: 'memlist' }].concat(v.jarvis.parts.map(function (p) {
        return c.el('li', {}, c.el('span', { class: 'chip' }, p.kind), c.el('span', { text: p.what }), c.el('span', { class: 'meta', text: num(p.chars).toLocaleString('en') + ' chars' }));
      }))));
    }
    return d;
  }

  // ---- Evals (after calls) ----
  var MARK = { pass: '✓', fail: '✗', pending: '…', warn: '!', skipped: '–', none: '–' };
  var VERDICT = { pass: 'passed', fail: 'failed', pending: 'pending', skipped: 'skipped', none: 'unverified' };
  function evals(run, c) {
    var e = run.evals;
    var line = recipeLine(run.profile, cache.summary);
    if ((!e || !e.signals || !e.signals.length) && !line) return null;
    var sigs = (e && e.signals) || [];
    var key = run.id + ':evals';
    var d = block(c, key, 'evalsbox', 'Evals (after calls)' + (e && e.verdict ? ' · ' + (VERDICT[e.verdict] || e.verdict) : '') + ' · ' + sigs.length + ' signal' + (sigs.length === 1 ? '' : 's'), false);
    d.append(c.el.apply(null, ['ul', { class: 'checks' }].concat(sigs.map(function (s) {
      var cls = s.state === 'pass' ? 'ok' : s.state === 'fail' ? 'bad' : s.state === 'warn' || s.state === 'pending' ? 'warn' : '';
      return c.el('li', { class: cls }, c.el('span', { text: (MARK[s.state] || '–') + ' ' + s.label + ': ' + s.detail }),
        s.url ? c.el('a', { href: s.url, target: /^#/.test(s.url) ? null : '_blank', rel: 'noopener noreferrer', text: /^#/.test(s.url) ? ' show' : ' link' }) : null);
    }))));
    if (line) d.append(c.el('div', { class: 'meta', text: 'Recipe ' + line }));
    return d;
  }

  // ---- the board's Evals & Loop summary ----
  function loadSummary(c, days) {
    if (cache.loading) return Promise.resolve();
    cache.loading = true;
    if (days) cache.summaryDays = days;
    return fetch('api/build/evals?days=' + cache.summaryDays).then(function (r) { return r.json(); })
      .then(function (s) { if (s && s.profiles) cache.summary = s; }).catch(function () { /* optional */ })
      .then(function () { cache.summaryAt = Date.now(); cache.loading = false; c.draw(); });
  }
  function summarySection(c) {
    if (Date.now() - cache.summaryAt > 120000) loadSummary(c);
    var s = cache.summary;
    var t = s && s.total;
    var key = 'evals:summary';
    var head = t && t.loops
      ? 'Evals & Loop (after calls) · ' + t.loops + ' loop' + (t.loops === 1 ? '' : 's') + ' · first try passes ' + rateText(t.first_try, t.gated) + ' · ' + num(t.retries) + ' retr' + (num(t.retries) === 1 ? 'y' : 'ies') + ' · ' + num(t.handed_back) + ' handed back'
      : 'Evals & Loop (after calls)';
    var d = block(c, key, 'evalsummary', head, false);
    var pick = c.el('select', { class: 'replyin daypick', 'aria-label': 'Window' });
    [7, 30, 90].forEach(function (n) { pick.append(c.el('option', { value: String(n), text: 'last ' + n + ' days' })); });
    pick.value = String(cache.summaryDays);
    pick.addEventListener('change', function () { loadSummary(c, Number(pick.value)); });
    d.append(c.el('div', { class: 'row' }, c.el('span', { class: 'meta', text: 'How often the Loop’s checks pass, per recipe (the run’s profile). First try: the first agent’s work passed tests and CI. A falling first-try rate or more hand-backs means the recipe or its prompt needs work.' }), pick));
    var rows = summaryRows(s);
    if (!s) { d.append(c.el('div', { class: 'meta', text: 'Loading…' })); return c.el('section', { class: 'evalsec', id: 'evals' }, d); }
    if (!rows.length) { d.append(c.el('div', { class: 'meta', text: 'No Loops started in this window.' })); return c.el('section', { class: 'evalsec', id: 'evals' }, d); }
    var th = function (x, cls, title) { return c.el('th', { class: cls || '', text: x, title: title || null }); };
    // data-label: the column's name, which a phone-width screen shows beside each value (factory.html stacks the rows).
    var td = function (x, cls, label) { return c.el('td', { class: cls || '', text: x, 'data-label': label || null }); };
    var table = c.el('table', { class: 'evaltable' }, c.el('thead', {}, c.el('tr', {},
      th('recipe'), th('loops', 'num'), th('first try', 'num', 'Loops whose first attempt passed the code gate, of the Loops that got a code verdict'),
      th('after retry', 'num', 'Loops a fresh agent rescued after failed checks'), th('retries', 'num', 'Fresh agents started after failed checks'),
      th('handed back', 'num', 'Loops that still failed after the last retry'), th('unchecked', 'num', 'Skipped (non-code, gate off) or unverified (bare pa run done)'),
      th('replays', 'num', 'pa eval build: replays of this profile that passed'), th('cost', 'num'))));
    var tb = c.el('tbody');
    rows.forEach(function (r) {
      tb.append(c.el('tr', { class: (r.total ? 'total ' : '') + r.hot }, td(r.recipe, 'recipe'), td(r.loops, 'num', 'loops'), td(r.first, 'num first', 'first try'), td(r.after, 'num', 'after retry'),
        td(r.retries, 'num', 'retries'), td(r.back, 'num bk', 'handed back'), td(r.unchecked, 'num', 'unchecked'), td(r.replay, 'num', 'replays'), td(r.cost, 'num', 'cost')));
    });
    table.append(tb);
    d.append(c.el('div', { class: 'tablewrap' }, table));
    return c.el('section', { class: 'evalsec', id: 'evals' }, d);
  }

  return Object.assign({ timeline: timeline, memory: memory, evals: evals, summarySection: summarySection }, pure);
});
