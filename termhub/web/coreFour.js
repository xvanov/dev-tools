// Core four (docs/native/CORE-FOUR.md; server: lib/coreFour.ts): a footer line under the active
// Claude terminal (model · context fill · cost · speed) and a panel with four tabs —
// Context, Model, Prompt, Tools — that shows what the model actually got and lets you change it.
//
// Control rules:
//   - /compact is typed into the session live (it changes no saved setting), only while the
//     agent is waiting on you, so it never lands in the middle of a turn;
//   - model, effort, permission mode, the appended prompt and the tool set change by restarting
//     Claude Code with new flags and resuming the same conversation (POST .../core-four/relaunch):
//     the CLI's own /model and /effort would also change the default for every new session.
//   - a Build run's terminal is view-only here: its settings belong to its profile.
//
// Reads app.js's globals (state, agentState, api, openTerminal, detachTerminal, refresh), all
// declared at the top level of a classic script. Server text goes in with textContent only.
(function () {
  'use strict';

  var footer = document.getElementById('cf-footer');
  var backdrop = document.getElementById('cf-backdrop');
  if (!footer || !backdrop || typeof state === 'undefined') return;
  var body = document.getElementById('cf-body');
  var titleEl = document.getElementById('cf-title');
  var tabs = backdrop.querySelectorAll('[data-cf-tab]');

  var MODELS = [
    { alias: 'haiku', label: 'Haiku 5.5', price: '$1 / $5', ctx: '1M', note: 'fast, cheap loops' },
    { alias: 'sonnet', label: 'Sonnet 5.5', price: '$3 / $15', ctx: '1M', note: 'daily driver' },
    { alias: 'opus', label: 'Opus 5.5', price: '$5 / $25', ctx: '1M', note: 'careful, hard work' },
    { alias: 'claude-fable-5-2', label: 'Fable 5.2', price: '$10 / $50', ctx: '1M', note: 'deepest reasoning' },
  ];
  var EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  var MODES = ['bypassPermissions', 'acceptEdits', 'auto', 'default', 'plan', 'dontAsk'];

  var ui = { open: false, id: null, tab: 'context', data: null, variant: null, detail: {}, timer: null, busy: false, msg: '', stack: null };

  // The model stack (termhub/model-stack.json via GET /api/model-stack): tiers for the Model tab, and
  // presets for the new-terminal dialog (app.js commandItems reads window.coreFourPresets).
  function loadStack(id) {
    return api('/api/model-stack' + (id ? '?session=' + encodeURIComponent(id) : '')).then(function (st) {
      ui.stack = st;
      window.coreFourPresets = (st.tiers || []).filter(function (t) { return t.available !== false; }).map(function (t) {
        return t.harness === 'opencode' ? 'opencode -m ' + t.model : 'claude --dangerously-skip-permissions --model ' + t.model;
      });
      render();
      return st;
    }).catch(function () {});
  }
  loadStack(null);

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function k(n) {
    if (n == null) return '—';
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(n);
  }
  function usd(v) { return v == null ? '—' : '$' + (v < 1 ? v.toFixed(3) : v.toFixed(2)); }
  function time(s) { try { return new Date(s).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { return ''; } }
  function shortModel(m) {
    if (!m) return '—';
    var x = /(fable|mythos|opus|sonnet|haiku)-(\d+)-(\d+)/i.exec(m);
    return x ? x[1][0].toUpperCase() + x[1].slice(1) + ' ' + x[2] + '.' + x[3] : m;
  }
  // ia3-1 shows a tier, not a brand: the stack tier a model belongs to (by the steer's alias, else by model).
  function tierOf(model, harness, alias) {
    var tiers = (ui.stack && ui.stack.tiers) || [];
    if (alias) { var a = tiers.find(function (t) { return t.alias === alias; }); if (a) return a; }
    if (!model) return null;
    return tiers.find(function (t) { return t.harness === harness && (t.model === model || (harness === 'claude' && model.indexOf(t.model) >= 0)); }) || null;
  }
  function bar(pct) {
    var b = el('span', 'cf-bar');
    var f = el('span', 'cf-bar-fill' + (pct >= 90 ? ' danger' : pct >= 70 ? ' warn' : ''));
    f.style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    b.appendChild(f);
    return b;
  }
  function activeSession() {
    return (state.sessions || []).find(function (s) { return s.id === state.activeId; }) || null;
  }
  function isOpencode(d) { return d && (d.kind === 'opencode' || d.harness === 'opencode'); }
  function money(v) { return v == null ? '—' : '$' + (v < 1 ? v.toFixed(3) : v.toFixed(2)); }
  function isBuild(s) { return !!(s && s.links && /^build-/.test(String(s.links.external || ''))); }
  function waiting(id) {
    var st = typeof agentState !== 'undefined' ? agentState.get(id) : null;
    return st === 'waiting';
  }

  // ---- footer ----
  function renderFooter() {
    var s = activeSession();
    var c = s && s.core;
    var show = !!(c && (c.model || c.ctxTokens));
    footer.classList.toggle('hidden', !show);
    if (!show) return;
    footer.textContent = '';
    var tier = tierOf(c.model, c.harness, null); // the model that answered, not the one asked for
    var label = tier ? tier.label : shortModel(c.model) + (ui.stack && c.harness === 'opencode' ? ' (not in stack)' : '');
    var mEl = el('span', 'cf-f-model', label + (c.effort ? ' · ' + c.effort : ''));
    mEl.title = c.model || '';
    footer.appendChild(mEl);
    var ctx = el('span', 'cf-f-ctx');
    ctx.appendChild(bar(c.ctxPct));
    ctx.appendChild(el('span', null, k(c.ctxTokens) + ' / ' + k(c.ctxWindow) + ' (' + (c.ctxPct == null ? '—' : c.ctxPct) + '%)'));
    footer.appendChild(ctx);
    footer.appendChild(el('span', 'cf-f-cost', usd(c.costUsd)));
    if (c.tps) footer.appendChild(el('span', 'cf-f-tps', Math.round(c.tps) + ' tok/s'));
    if (c.compactions) footer.appendChild(el('span', 'cf-f-compact', '⟲' + c.compactions));
    footer.appendChild(el('span', 'cf-f-open', c.capturing ? 'core four ›' : 'core four (no capture) ›'));
    footer.title = 'Context, model, prompt and tools of this session. Click for details.';
  }
  footer.addEventListener('click', function () { var s = activeSession(); if (s) openPanel(s.id); });
  setInterval(renderFooter, 2000);

  // ---- panel ----
  function openPanel(id) {
    ui.open = true; ui.id = id; ui.variant = null; ui.detail = {}; ui.msg = '';
    backdrop.classList.remove('hidden');
    load();
    loadStack(id);
    clearInterval(ui.timer);
    ui.timer = setInterval(function () { if (ui.tab === 'context') load(); }, 3000);
  }
  function closePanel() {
    ui.open = false;
    clearInterval(ui.timer);
    backdrop.classList.add('hidden');
  }
  document.getElementById('cf-close').addEventListener('click', closePanel);
  backdrop.addEventListener('click', function (e) { if (e.target === backdrop) closePanel(); });
  Array.prototype.forEach.call(tabs, function (b) {
    b.addEventListener('click', function () { ui.tab = b.getAttribute('data-cf-tab'); render(); });
  });

  function load() {
    var id = ui.id;
    return api('/api/sessions/' + encodeURIComponent(id) + '/core-four').then(function (d) {
      if (id !== ui.id) return;
      ui.data = d;
      if (!ui.variant && d.capture) ui.variant = d.capture.main;
      render();
    }).catch(function (e) {
      ui.data = { error: e.message };
      render();
    });
  }
  function loadVariant(v) {
    if (!v || ui.detail[v]) return Promise.resolve(ui.detail[v]);
    return api('/api/sessions/' + encodeURIComponent(ui.id) + '/core-four?variant=' + encodeURIComponent(v)).then(function (d) {
      ui.detail[v] = d;
      render();
    }).catch(function () {});
  }

  function render() {
    if (!ui.open) return;
    Array.prototype.forEach.call(tabs, function (b) { b.classList.toggle('active', b.getAttribute('data-cf-tab') === ui.tab); });
    var s = (state.sessions || []).find(function (x) { return x.id === ui.id; });
    titleEl.textContent = 'Core four · ' + (s ? s.title || s.id : ui.id);
    var scroll = body.scrollTop;
    body.textContent = '';
    var d = ui.data;
    if (!d) { body.appendChild(el('p', 'cf-dim', 'Loading…')); return; }
    if (d.error) { body.appendChild(el('p', 'cf-dim', d.error)); return; }
    if (ui.msg) body.appendChild(el('p', 'cf-msg', ui.msg));
    if (d.note) body.appendChild(el('p', 'cf-note', d.note));
    body.appendChild(dumpBar());
    ({ context: renderContext, model: renderModel, prompt: renderPrompt, tools: renderTools })[ui.tab](d, s);
    body.scrollTop = scroll;
  }

  // ia3-1's dumps: this tab as markdown (copy or download), or all four files (GET …/core-four/dump).
  var DUMP_FILE = { context: 'context.md', model: 'model.md', prompt: 'system-prompt.md', tools: 'tools.md' };
  function fetchDump(full) {
    return api('/api/sessions/' + encodeURIComponent(ui.id) + '/core-four/dump' + (full ? '?full=1' : '')).then(function (r) { return r.files || {}; });
  }
  function save(name, text) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }
  function dumpBar() {
    var row = el('div', 'cf-row cf-dump');
    var name = DUMP_FILE[ui.tab];
    var full = ui.tab === 'context';
    var run = function (fn) {
      return function () {
        ui.busy = true; render();
        fetchDump(full).then(fn).catch(function (e) { ui.msg = e.message; }).then(function () { ui.busy = false; render(); });
      };
    };
    row.appendChild(button('Copy ' + name, run(function (f) {
      return navigator.clipboard ? navigator.clipboard.writeText(f[name] || '').then(function () { ui.msg = 'Copied ' + name + '.'; }) : null;
    })));
    row.appendChild(button('Download ' + name, run(function (f) { save(name, f[name] || ''); ui.msg = 'Saved ' + name + '.'; })));
    row.appendChild(button('Download all four', run(function (f) {
      Object.keys(f).forEach(function (n) { save(n, f[n]); });
      ui.msg = 'Saved ' + Object.keys(f).join(', ') + '.';
    })));
    return row;
  }

  function kv(rows) {
    var t = el('div', 'cf-kv');
    rows.forEach(function (r) {
      if (!r) return;
      t.appendChild(el('span', 'cf-k', r[0]));
      var v = el('span', 'cf-v');
      if (r[1] instanceof Node) v.appendChild(r[1]); else v.textContent = r[1];
      t.appendChild(v);
    });
    return t;
  }
  function section(title) { var h = el('h3', 'cf-h', title); body.appendChild(h); return h; }
  function noCapture(d) {
    var p = el('div', 'cf-note');
    p.appendChild(el('p', null, d.capturing === false && d.kind === 'claude'
      ? 'Not captured: this session started before capture was on. Restart it to see the exact prompt and tools (the conversation is kept).'
      : 'Nothing captured for this session.'));
    var s = (state.sessions || []).find(function (x) { return x.id === ui.id; });
    if (d.kind === 'claude' && !isBuild(s)) p.appendChild(button('Restart to capture', function () { relaunch({ restart: true }); }));
    body.appendChild(p);
  }
  function button(label, fn, cls) {
    var b = el('button', 'cf-btn' + (cls ? ' ' + cls : ''), label);
    b.disabled = ui.busy;
    b.addEventListener('click', fn);
    return b;
  }

  // Context: what is in the window, and what each reply cost.
  function renderContext(d) {
    var t = d.transcript, c = d.capture;
    if (!t && !c) { body.appendChild(el('p', 'cf-dim', 'No transcript yet.')); return; }
    if (t) {
      var ctx = el('span', 'cf-inline');
      ctx.appendChild(bar(t.context.pct));
      ctx.appendChild(el('span', null, k(t.context.tokens) + ' / ' + k(t.context.window) + ' tokens (' + t.context.pct + '%)'));
      body.appendChild(kv([
        ['context', ctx],
        ['tokens', 'in ' + k(t.totals.in) + ' · out ' + k(t.totals.out) + ' · cache read ' + k(t.totals.cache_read) + ' · cache write ' + k(t.totals.cache_write)],
        ['cost', usd(t.totals.cost_usd) + (isOpencode(d) ? ' (opencode, at the provider\'s real price)' : ' at API list prices (notional on the subscription)')],
        ['replies', t.totals.messages + ' · tool calls ' + t.tool_calls + (t.tool_errors ? ' (' + t.tool_errors + ' failed)' : '')],
        c ? ['requests', c.count + ' captured' + (c.tps ? ' · ' + c.tps + ' tok/s avg' : '') + (c.last && c.last.ttft_ms != null ? ' · first token ' + (c.last.ttft_ms / 1000).toFixed(1) + ' s' : '')] : null,
        ['compactions', t.compactions.length ? t.compactions.map(function (x) { return time(x.at) + ' ' + x.trigger + ' ' + k(x.pre) + '→' + k(x.post); }).join(' · ') : 'none'],
      ]));
    }
    // What fills the window, from the newest request's size: system prompt, tools, messages.
    if (c && c.last && c.last.chars && c.last.context) {
      var ch = c.last.chars, total = ch.system + ch.tools + ch.messages;
      if (total) {
        section('What fills the context (estimated from size)');
        var parts = [['system prompt', ch.system, 'sys'], ['tools', ch.tools, 'tools'], ['messages', ch.messages, 'msgs']];
        var stack = el('div', 'cf-stack');
        parts.forEach(function (p) { var seg = el('span', 'cf-seg cf-seg-' + p[2]); seg.style.width = (100 * p[1] / total) + '%'; seg.title = p[0]; stack.appendChild(seg); });
        body.appendChild(stack);
        body.appendChild(kv(parts.map(function (p) { return [p[0], '≈' + k(Math.round(c.last.context * p[1] / total)) + ' tokens (' + Math.round(100 * p[1] / total) + '%)']; })));
      }
    }
    var s = (state.sessions || []).find(function (x) { return x.id === ui.id; });
    if (s && s.alive && (d.kind === 'claude' || isOpencode(d))) {
      section('Control');
      var row = el('div', 'cf-row');
      var focus = el('input', 'cf-input');
      focus.placeholder = 'optional: what the summary should keep';
      row.appendChild(focus);
      var ok = waiting(ui.id);
      if (isOpencode(d)) focus.placeholder = 'opencode compacts on its own terms (no focus text)';
      var b = button('Compact now', function () {
        if (isOpencode(d)) { live({ compact: true }); return; }
        var text = '/compact' + (focus.value.trim() ? ' ' + focus.value.trim().replace(/[\r\n]+/g, ' ') : '');
        type(text);
      });
      b.disabled = ui.busy || !ok;
      row.appendChild(b);
      body.appendChild(row);
      if (!ok) body.appendChild(el('p', 'cf-dim', 'Available while the agent is waiting on you, so the command never lands mid-turn.'));
    }
    if (t && t.turns.length) {
      section('Replies (newest first)');
      var list = el('div', 'cf-turns');
      t.turns.slice().reverse().forEach(function (x) {
        var r = el('div', 'cf-turn');
        r.appendChild(el('div', 'cf-turn-head', time(x.at) + ' · ' + shortModel(x.model) + ' · in ' + k(x.in) + ' out ' + k(x.out) + ' cache ' + k(x.cache_read) + '/' + k(x.cache_write) + ' · ctx ' + k(x.context) + ' · ' + usd(x.cost_usd)));
        if (x.text) r.appendChild(el('div', 'cf-turn-text', x.text));
        if (x.tools.length) r.appendChild(el('div', 'cf-turn-tools', '→ ' + x.tools.join(', ')));
        list.appendChild(r);
      });
      body.appendChild(list);
    }
  }

  // Model: what ran, and a restart to change it.
  function renderModel(d, s) {
    var t = d.transcript, c = d.capture, last = c && c.last;
    body.appendChild(kv([
      ['model', shortModel((last && last.model) || (t && t.model)) + ((last && last.model) || (t && t.model) ? '  (' + ((last && last.model) || t.model) + ')' : '')],
      ['effort', last ? last.effort || 'not sent' : 'unknown (not captured)'],
      ['thinking', last ? last.thinking || 'off' : 'unknown'],
      ['speed', c && c.tps ? c.tps + ' output tokens/s average' : '—'],
      ['command', d.command || '—'],
    ]));
    if (c && c.variants.length > 1) {
      section('Models by agent');
      body.appendChild(kv(c.variants.map(function (v) { return [v.tools + ' tools', shortModel(v.model) + ' · ' + v.count + ' requests · ' + (v.preview || '').slice(0, 70)]; })));
    }
    if (isOpencode(d)) { renderOpencodeModel(d, s); return; }
    if (!controllable(d, s)) return;
    section('Change (restarts Claude Code, keeps the conversation)');
    var pick = { model: null, effort: null, permissionMode: null };
    var grid = tierGrid('claude', function (t) { pick.model = t.model; });
    body.appendChild(grid);
    var row = el('div', 'cf-row');
    row.appendChild(select('effort', EFFORTS, function (v) { pick.effort = v; }));
    row.appendChild(select('permission mode', MODES, function (v) { pick.permissionMode = v; }));
    row.appendChild(button('Restart with these', function () {
      var change = {};
      Object.keys(pick).forEach(function (key) { if (pick[key]) change[key] = pick[key]; });
      if (!Object.keys(change).length) { ui.msg = 'Pick a model, effort or permission mode first.'; render(); return; }
      relaunch(change);
    }, 'primary'));
    body.appendChild(row);
    body.appendChild(el('p', 'cf-dim', 'Why a restart: Claude Code\'s own /model and /effort also change your default for every new session.'));
  }
  // The stack's tiers for one harness as buttons: label, perf, price, context, note (ia3-1's picker).
  function tierGrid(harness, onPick, activeAlias) {
    var grid = el('div', 'cf-tiers');
    var tiers = ((ui.stack && ui.stack.tiers) || []).filter(function (t) { return t.harness === harness; });
    if (!tiers.length && harness === 'claude') tiers = MODELS.map(function (m) { return { label: m.label, model: m.alias, note: m.note, name: m.label, price: m.price, ctx: m.ctx }; });
    tiers.forEach(function (t) {
      var b = el('button', 'cf-tier' + (t.available === false ? ' off' : '') + (activeAlias && t.alias === activeAlias ? ' active' : ''));
      b.disabled = t.available === false;
      if (t.why) b.title = t.why;
      b.appendChild(el('strong', null, t.label + (t.perf != null ? ' · ' + t.perf + ' perf' : '')));
      b.appendChild(el('span', null, t.price || ((t.cost_in != null ? '$' + t.cost_in + ' / $' + t.cost_out + ' per 1M' : 'price unknown') + ' · ' + (t.context ? k(t.context) + ' ctx' : '? ctx'))));
      b.appendChild(el('span', 'cf-dim', (t.name || t.model) + (t.thinking ? ' · thinking ' + t.thinking : '') + (t.maxTokens ? ' · max ' + k(t.maxTokens) + ' out' : '') + (t.default ? ' · default' : '') + (t.note ? ' — ' + t.note : '') + (t.available === false ? ' (' + (t.why || 'not available here') + ')' : '')));
      b.addEventListener('click', function () {
        onPick(t);
        Array.prototype.forEach.call(grid.children, function (x) { x.classList.toggle('active', x === b); });
      });
      grid.appendChild(b);
    });
    return grid;
  }

  // opencode: steer the session live (lib/coreFourOpencode.ts): the Jarvis plugin applies the
  // steer to every new message — model and effort, agent, appended prompt, tools on/off.
  function steerOf(d) { return (d && d.steer) || {}; }
  function opencodeReady(d, s) {
    if (!s || !s.alive) return false;
    if (isBuild(s)) { body.appendChild(el('p', 'cf-note', 'This is a Build run: view only.')); return false; }
    if (!d.capturing) { body.appendChild(el('p', 'cf-note', 'Started without the Jarvis plugin (before this existed, or TERMHUB_CORE_FOUR=off): start a new opencode session to steer it.')); return false; }
    return true;
  }
  function steerLine(d) {
    var st = steerOf(d), keys = Object.keys(st);
    var row = el('div', 'cf-row');
    row.appendChild(el('span', keys.length ? 'cf-msg' : 'cf-dim', keys.length
      ? 'Steering every new message: ' + keys.map(function (k) { return k === 'appendPrompt' ? 'appended prompt' : k === 'systemPrompt' ? 'own system prompt (' + st.systemPrompt.length + ' chars)' : k === 'maxTokens' ? 'output cap ' + st.maxTokens : k === 'tools' ? 'tools ' + Object.keys(st.tools).filter(function (n) { return st.tools[n] === false; }).map(function (n) { return '−' + n; }).join(' ') : k + ' ' + st[k]; }).join(' · ')
      : 'Not steered: opencode uses its own model, agent, prompt and tools.'));
    if (keys.length) row.appendChild(button('Clear', function () { live({ clear: true }); }));
    body.appendChild(row);
  }
  function renderOpencodeModel(d, s) {
    if (!opencodeReady(d, s)) return;
    var st = ui.stack || {};
    steerLine(d);
    section('Tiers');
    body.appendChild(tierGrid('opencode', function (t) { live({ tier: t.alias }); }, steerOf(d).tier));
    var mrow = el('div', 'cf-row');
    mrow.appendChild(el('span', 'cf-dim', 'Output cap per reply (tokens)'));
    var mt = el('input', 'cf-input');
    mt.type = 'number'; mt.min = '256'; mt.placeholder = 'none';
    mt.value = steerOf(d).maxTokens || '';
    mrow.appendChild(mt);
    mrow.appendChild(button('Set', function () { live({ maxTokens: mt.value ? Number(mt.value) : null }); }));
    body.appendChild(mrow);
    section('Any model');
    var row = el('div', 'cf-row');
    var models = st.models || [];
    var msel = el('select', 'cf-input');
    var cur = steerOf(d).model || (d.transcript && d.transcript.model);
    models.slice().sort(function (a, b) { return a.model.localeCompare(b.model); }).forEach(function (m) {
      var o = el('option', null, m.model + (m.cost_in != null ? ' · $' + m.cost_in + '/$' + m.cost_out : '') + (m.context ? ' · ' + k(m.context) : ''));
      o.value = m.model;
      if (m.model === cur) o.selected = true;
      msel.appendChild(o);
    });
    var vsel = el('select', 'cf-input');
    var fillVariants = function () {
      vsel.textContent = '';
      vsel.appendChild(el('option', null, '(default effort)')).value = '';
      var m = models.find(function (x) { return x.model === msel.value; });
      ((m && m.variants) || []).forEach(function (v) { var o = vsel.appendChild(el('option', null, v)); o.value = v; if (v === steerOf(d).variant) o.selected = true; });
    };
    msel.addEventListener('change', fillVariants);
    fillVariants();
    row.appendChild(msel);
    row.appendChild(vsel);
    row.appendChild(button('Use', function () { live({ model: msel.value, variant: vsel.value || null }); }, 'primary'));
    body.appendChild(row);
    if (!models.length) body.appendChild(el('p', 'cf-dim', 'Loading the model list…'));
    if (st.agents && st.agents.length) {
      section('Agent (its own prompt, tools and permissions)');
      var arow = el('div', 'cf-row');
      st.agents.forEach(function (a) {
        var on = (steerOf(d).agent || (d.transcript && d.transcript.agent)) === a.name;
        var b = button(a.name, function () { live({ agent: a.name }); }, on ? 'primary' : '');
        b.title = a.description || '';
        arow.appendChild(b);
      });
      body.appendChild(arow);
    }
    body.appendChild(el('p', 'cf-dim', 'Takes effect from the next message, without a restart. opencode\'s own header keeps showing the model it picked; the footer here shows the model that answered.'));
  }

  function live(change) {
    ui.busy = true; ui.msg = 'Working…'; render();
    api('/api/sessions/' + encodeURIComponent(ui.id) + '/core-four/live', { method: 'POST', body: JSON.stringify(change) })
      .then(function (r) { ui.msg = 'Done: ' + r.done.join(', '); if (r.view) ui.data = r.view; })
      .catch(function (e) { ui.msg = e.message; })
      .then(function () { ui.busy = false; render(); });
  }
  // After a restart: close the old terminal tab, open the new one, keep the panel on it.
  function swapTo(oldId, info) {
    if (typeof detachTerminal === 'function' && state.open.has(oldId)) detachTerminal(oldId);
    ui.id = info.id; ui.detail = {}; ui.variant = null;
    return Promise.resolve(typeof refresh === 'function' ? refresh() : null).then(function () {
      if (typeof openTerminal === 'function') openTerminal(info.id, info.title, info.kind);
      return load();
    });
  }

  function select(label, values, onChange) {
    var wrap = el('label', 'cf-select');
    wrap.appendChild(el('span', null, label));
    var sel = el('select');
    sel.appendChild(el('option', null, '(keep)')).value = '';
    values.forEach(function (v) { sel.appendChild(el('option', null, v)).value = v; });
    sel.addEventListener('change', function () { onChange(sel.value || null); });
    wrap.appendChild(sel);
    return wrap;
  }
  function controllable(d, s) {
    if (isOpencode(d)) return false;
    if (!s || !s.alive || d.kind !== 'claude' || !d.agentSessionId) return false;
    if (isBuild(s)) { body.appendChild(el('p', 'cf-note', 'This is a Build run: view only. Its model, prompt and tools come from its profile (PA → Agents).')); return false; }
    return true;
  }

  function variantPicker(c) {
    var wrap = el('label', 'cf-select');
    wrap.appendChild(el('span', null, 'agent'));
    var sel = el('select');
    c.variants.forEach(function (v, i) {
      var o = el('option', null, (v.agent ? v.agent + ' · ' : i === 0 ? 'main · ' : '') + v.tools + ' tools · ' + v.count + ' req · ' + shortModel(v.model) + ' · ' + (v.preview || '').slice(0, 50));
      o.value = v.variant;
      if (v.variant === ui.variant) o.selected = true;
      sel.appendChild(o);
    });
    sel.addEventListener('change', function () { ui.variant = sel.value; render(); });
    wrap.appendChild(sel);
    return wrap;
  }
  function copyButton(text) {
    return button('Copy', function () {
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { ui.msg = 'Copied.'; render(); });
    });
  }

  // Prompt: the system prompt verbatim, and an appended prompt to change it.
  function renderPrompt(d, s) {
    var c = d.capture;
    if (!c || !c.variants.length) noCapture(d);
    else {
      var row = el('div', 'cf-row');
      row.appendChild(variantPicker(c));
      var v = ui.detail[ui.variant];
      if (v) row.appendChild(copyButton(v.system));
      body.appendChild(row);
      if (!v) { loadVariant(ui.variant); body.appendChild(el('p', 'cf-dim', 'Loading…')); }
      else {
        body.appendChild(el('p', 'cf-dim', v.system_chars.toLocaleString() + ' characters · ≈' + k(v.system_tokens_est) + ' tokens · exactly as sent on the latest request of this agent'));
        body.appendChild(el('pre', 'cf-pre', v.system));
      }
    }
    if (isOpencode(d)) {
      if (!opencodeReady(d, s)) return;
      section('Replace the whole system prompt (live, from the next model call)');
      steerLine(d);
      var sta = el('textarea', 'cf-textarea');
      sta.value = steerOf(d).systemPrompt || '';
      sta.placeholder = 'Your own system prompt instead of opencode\'s (ia3-1\'s --system-prompt). The main agent only; title and compaction calls keep theirs. Empty = opencode\'s own.';
      body.appendChild(sta);
      var srow = el('div', 'cf-row');
      srow.appendChild(button('Apply', function () { live({ systemPrompt: sta.value || null }); }, 'primary'));
      if (steerOf(d).systemPrompt) srow.appendChild(button('Back to opencode\'s prompt', function () { live({ systemPrompt: null }); }));
      body.appendChild(srow);
      section('Append to the system prompt (live, from the next message)');
      var ota = el('textarea', 'cf-textarea');
      ota.value = steerOf(d).appendPrompt || '';
      ota.placeholder = 'Text added after opencode\'s own prompt on every new message. Empty = none.';
      body.appendChild(ota);
      body.appendChild(button('Apply', function () { live({ appendPrompt: ota.value || null }); }, 'primary'));
      return;
    }
    if (!controllable(d, s)) return;
    section('Append to the system prompt (restarts, keeps the conversation)');
    var ta = el('textarea', 'cf-textarea');
    ta.placeholder = 'Text added after Claude Code\'s own prompt. Empty = remove what was appended.';
    body.appendChild(ta);
    body.appendChild(button('Restart with this appended prompt', function () { relaunch({ appendPrompt: ta.value }); }, 'primary'));
  }

  // Tools: the list the model was offered, as TypeScript, and which were used.
  function renderTools(d, s) {
    var c = d.capture, t = d.transcript;
    if (!c || !c.variants.length) noCapture(d);
    else {
      var row = el('div', 'cf-row');
      row.appendChild(variantPicker(c));
      var v = ui.detail[ui.variant];
      if (v) row.appendChild(copyButton(v.tools_ts));
      body.appendChild(row);
      if (!v) { loadVariant(ui.variant); body.appendChild(el('p', 'cf-dim', 'Loading…')); }
      else {
        body.appendChild(el('p', 'cf-dim', v.tool_names.length + ' tools offered · ≈' + k(v.tools_tokens_est) + ' tokens of definitions'));
        var chips = el('div', 'cf-chips');
        var used = (t && t.tools) || {};
        v.tool_names.forEach(function (name) {
          chips.appendChild(el('span', 'cf-chip' + (used[name] ? ' used' : ''), name + (used[name] ? ' ×' + used[name] : '')));
        });
        body.appendChild(chips);
        body.appendChild(el('pre', 'cf-pre', v.tools_ts));
      }
    }
    if (!c && t && t.tool_calls) {
      section('Used (from the transcript)');
      body.appendChild(kv(Object.keys(t.tools).map(function (n) { return [n, '×' + t.tools[n]]; })));
    }
    if (isOpencode(d)) {
      if (!opencodeReady(d, s) || !v) return;
      section('Tools on/off (live, from the next message)');
      var off = (steerOf(d).tools) || {};
      var all = v.tool_names.concat(Object.keys(off).filter(function (n) { return v.tool_names.indexOf(n) < 0; }));
      var boxes = el('div', 'cf-chips');
      var state2 = {};
      all.forEach(function (n) {
        var lab = el('label', 'cf-chip');
        var cb = el('input');
        cb.type = 'checkbox';
        cb.checked = off[n] !== false;
        state2[n] = cb;
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(' ' + n));
        boxes.appendChild(lab);
      });
      body.appendChild(boxes);
      body.appendChild(button('Apply', function () {
        var t = {};
        Object.keys(state2).forEach(function (n) { if (!state2[n].checked) t[n] = false; });
        live({ tools: Object.keys(t).length ? t : null });
      }, 'primary'));
      return;
    }
    if (!controllable(d, s)) return;
    section('Change the tool set (restarts, keeps the conversation)');
    var r1 = el('div', 'cf-row');
    var builtins = el('input', 'cf-input');
    builtins.placeholder = 'built-in tools: default, or e.g. Bash,Read,Edit (empty box = keep)';
    r1.appendChild(builtins);
    body.appendChild(r1);
    var r2 = el('div', 'cf-row');
    var deny = el('input', 'cf-input');
    deny.placeholder = 'deny rules, comma-separated: e.g. WebFetch, Bash(rm:*)';
    r2.appendChild(deny);
    body.appendChild(r2);
    body.appendChild(button('Restart with this tool set', function () {
      var change = {};
      if (builtins.value.trim()) change.tools = builtins.value.trim().replace(/\s+/g, '');
      if (deny.value.trim()) change.disallowedTools = deny.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      if (!Object.keys(change).length) { ui.msg = 'Fill in at least one box.'; render(); return; }
      relaunch(change);
    }, 'primary'));
  }

  function type(text) {
    ui.busy = true; render();
    api('/api/sessions/' + encodeURIComponent(ui.id) + '/input', { method: 'POST', body: JSON.stringify({ data: text }) })
      .then(function () { ui.msg = 'Sent ' + text; })
      .catch(function (e) { ui.msg = e.message; })
      .then(function () { ui.busy = false; render(); });
  }

  function relaunch(change) {
    var s = (state.sessions || []).find(function (x) { return x.id === ui.id; });
    if (!s) return;
    if (!window.confirm('Restart this Claude session with the new settings? The conversation is resumed; a turn in progress is stopped.')) return;
    ui.busy = true; ui.msg = 'Restarting…'; render();
    var oldId = ui.id;
    api('/api/sessions/' + encodeURIComponent(oldId) + '/core-four/relaunch', { method: 'POST', body: JSON.stringify(change) })
      .then(function (info) {
        ui.msg = 'Restarted: ' + info.command;
        return swapTo(oldId, info);
      })
      .catch(function (e) { ui.msg = e.message; })
      .then(function () { ui.busy = false; render(); });
  }

  document.addEventListener('keydown', function (e) { if (ui.open && e.key === 'Escape') closePanel(); });
})();
