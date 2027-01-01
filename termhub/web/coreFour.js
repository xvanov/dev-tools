// Core four (docs/native/CORE-FOUR.md; server: lib/coreFour/): a footer line under the active agent
// terminal (tier or model · context fill · cost · speed) and a panel with four tabs — Context, Model,
// Prompt, Tools — that shows what the model actually got and lets you change it, and a fifth, Memory &
// skills: what reached the agent between calls (instruction and memory files loaded or read, memory it
// wrote, skills offered and used; lib/coreFour/memory.ts, docs/native/HARNESS.md). View only.
//
// One renderer for both harnesses (Claude Code, opencode). What can be changed, and how, comes from the
// session's core-four view (GET /api/sessions/:id/core-four → `controls`): each Change field is `live`
// (from the next message: opencode's plugin, or Claude's /compact typed while the agent waits on you),
// `restart` (Claude Code is restarted with new flags and resumes the same conversation; its own /model and
// /effort would also change the default for every new session) or `unsupported` (hidden). Every change
// goes to POST /api/sessions/:id/core-four/control; a restart answers with the new session, which takes
// the old one's place. A Build run's terminal is view-only here: its settings belong to its profile.
//
// Reads app.js's globals (state, agentState, api, openTerminal, detachTerminal, refresh), all declared at
// the top level of a classic script. Server text goes in with textContent only.
(function () {
  'use strict';

  var footer = document.getElementById('cf-footer');
  var backdrop = document.getElementById('cf-backdrop');
  if (!footer || !backdrop || typeof state === 'undefined') return;
  var body = document.getElementById('cf-body');
  var titleEl = document.getElementById('cf-title');
  var tabs = backdrop.querySelectorAll('[data-cf-tab]');

  // Claude models when the stack has no claude tiers (a stack file without them).
  var CLAUDE_MODELS = ['haiku', 'sonnet', 'opus', 'claude-fable-5-2'];
  var EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  var MODES = ['bypassPermissions', 'acceptEdits', 'auto', 'default', 'plan', 'dontAsk'];

  var ui = { open: false, id: null, tab: 'context', data: null, variant: null, detail: {}, timer: null, busy: false, msg: '', stack: null };

  // The model stack (termhub/model-stack.json via GET /api/model-stack): tiers for the Model tab, and
  // presets for the new-terminal dialog (app.js commandItems reads window.coreFourPresets).
  function loadStack(id) {
    return api('/api/model-stack' + (id ? '?session=' + encodeURIComponent(id) : '')).then(function (st) {
      ui.stack = st;
      window.coreFourPresets = (st.tiers || []).filter(function (t) { return t.available !== false; }).map(function (t) {
        // The local tier's model may be off; `local-agent code` starts it first (app.js has the same line, so it shows once).
        if (/^local\//.test(t.model)) return 'local-agent code --think ' + (t.thinking || 'low') + ' --auto';
        return t.harness === 'opencode' ? 'opencode -m ' + t.model : 'claude --dangerously-skip-permissions --model ' + t.model + (t.thinking ? ' --effort ' + t.thinking : '');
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
  function tiersOf(harness) { return ((ui.stack && ui.stack.tiers) || []).filter(function (t) { return t.harness === harness; }); }
  // ia3-1 shows a tier, not a brand: the stack tier a model belongs to (by alias, else by model).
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
  function panelSession() { return (state.sessions || []).find(function (x) { return x.id === ui.id; }) || null; }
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
    var label = tier ? tier.label : shortModel(c.model) + (ui.stack ? ' (not in stack)' : '');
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
    var s = panelSession();
    titleEl.textContent = 'Core four · ' + (s ? s.title || s.id : ui.id);
    var scroll = body.scrollTop;
    body.textContent = '';
    var d = ui.data;
    if (!d) { body.appendChild(el('p', 'cf-dim', 'Loading…')); return; }
    if (d.error && !d.harness) { body.appendChild(el('p', 'cf-dim', d.error)); return; }
    if (ui.msg) body.appendChild(el('p', 'cf-msg', ui.msg));
    if (d.note) body.appendChild(el('p', 'cf-note', d.note));
    if (DUMP_FILE[ui.tab]) body.appendChild(dumpBar());
    ({ context: renderContext, model: renderModel, prompt: renderPrompt, tools: renderTools, memory: renderMemory })[ui.tab](d, s);
    body.scrollTop = scroll;
  }

  // ---- controls: what this harness can change, and how ----
  function how(d, field) { return (d && d.controls && d.controls[field]) || 'unsupported'; }
  function can(d, field) { return how(d, field) !== 'unsupported'; }
  function changeOf(d) { return (d && d.change) || {}; }
  function anyRestart(d) { return Object.keys((d && d.controls) || {}).some(function (f) { return d.controls[f] === 'restart'; }); }
  // May this panel change the session at all? Says why not, once, when it may not.
  function controllable(d, s) {
    if (!s || !s.alive || !d.controls) return false;
    if (isBuild(s)) { body.appendChild(el('p', 'cf-note', 'This is a Build run: view only. Its model, prompt and tools come from its profile (PA → Agents).')); return false; }
    if (!d.capturing && !anyRestart(d)) { body.appendChild(el('p', 'cf-note', 'Started without the Jarvis plugin (before this existed, or TERMHUB_CORE_FOUR=off): start a new session to change it.')); return false; }
    return true;
  }
  // A section heading for a control, marked with how it applies.
  function controlSection(d, field, title) {
    var h = section(title);
    var mode = how(d, field);
    h.appendChild(el('span', 'cf-badge cf-badge-' + mode, mode === 'live' ? 'live' : 'restarts, keeps the conversation'));
    return h;
  }
  function changeLine(d) {
    var line = d.change_line || '';
    var row = el('div', 'cf-row');
    row.appendChild(el('span', line ? 'cf-msg' : 'cf-dim', line ? 'In force: ' + line : 'Nothing changed: the harness\'s own model, prompt and tools.'));
    if (line && Object.keys(changeOf(d)).some(function (f) { return f !== 'permissionMode'; })) {
      row.appendChild(button('Clear', function () { control({ clear: true }, d); }));
    }
    body.appendChild(row);
  }

  function control(change, d) {
    var restarts = Object.keys(change).some(function (f) { return f === 'restart' || (f === 'clear' ? anyRestart(d) : how(d, f) === 'restart'); });
    if (restarts && !window.confirm('Restart this session with the new settings? The conversation is resumed; a turn in progress is stopped.')) return;
    ui.busy = true; ui.msg = restarts ? 'Restarting…' : 'Working…'; render();
    var oldId = ui.id;
    api('/api/sessions/' + encodeURIComponent(oldId) + '/core-four/control', { method: 'POST', body: JSON.stringify(change) })
      .then(function (r) {
        ui.msg = 'Done: ' + (r.done || []).join(', ');
        if (r.replaced) { ui.msg += ' · ' + r.command; return swapTo(oldId, r); }
        if (r.view) ui.data = r.view;
        return null;
      })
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

  // ia3-1's dumps: this tab as markdown (copy or download), or all four files (GET …/core-four/dump).
  var DUMP_FILE = { context: 'context.md', model: 'model.md', prompt: 'system-prompt.md', tools: 'tools.md' };
  var DUMP_WHAT = { context: 'the conversation', model: 'the model and tiers', prompt: 'the system prompt', tools: 'the tool list' };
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
    var what = DUMP_WHAT[ui.tab] || 'this tab';
    var copy = button('Copy as markdown', run(function (f) {
      return navigator.clipboard ? navigator.clipboard.writeText(f[name] || '').then(function () { ui.msg = 'Copied ' + what + ' (' + name + ').'; }) : null;
    }));
    copy.title = 'Copy ' + what + ' to the clipboard as markdown (' + name + ')';
    row.appendChild(copy);
    var one = button('Download ' + name, run(function (f) { save(name, f[name] || ''); ui.msg = 'Saved ' + name + '.'; }));
    one.title = 'Save ' + what + ' as a markdown file';
    row.appendChild(one);
    var all = button('Download all 4 files', run(function (f) {
      Object.keys(f).forEach(function (n) { save(n, f[n]); });
      ui.msg = 'Saved ' + Object.keys(f).join(', ') + '.';
    }));
    all.title = 'Save the four tabs at once: context.md (the conversation), model.md (model and tiers), system-prompt.md, tools.md';
    row.appendChild(all);
    row.appendChild(el('span', 'cf-dump-help', 'The 4 files are these four tabs as markdown: the conversation, the model, the system prompt and the tool list.'));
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
  function button(label, fn, cls) {
    var b = el('button', 'cf-btn' + (cls ? ' ' + cls : ''), label);
    b.disabled = ui.busy;
    b.addEventListener('click', fn);
    return b;
  }
  function select(label, values, current, onChange, keepLabel) {
    var wrap = el('label', 'cf-select');
    if (label) wrap.appendChild(el('span', null, label));
    var sel = el('select');
    sel.appendChild(el('option', null, keepLabel || '(keep)')).value = '';
    values.forEach(function (v) { var o = sel.appendChild(el('option', null, v)); o.value = v; if (v === current) o.selected = true; });
    sel.addEventListener('change', function () { onChange(sel.value || null); });
    wrap.appendChild(sel);
    return wrap;
  }
  function noCapture(d, s) {
    var p = el('div', 'cf-note');
    p.appendChild(el('p', null, d.capturing === false && anyRestart(d)
      ? 'Not captured: this session started before capture was on. Restart it to see the exact prompt and tools (the conversation is kept).'
      : 'Nothing captured for this session.'));
    if (d.capturing === false && anyRestart(d) && s && s.alive && !isBuild(s)) p.appendChild(button('Restart to capture', function () { control({ restart: true }, d); }));
    body.appendChild(p);
  }

  // ---- Context: what is in the window, and what each reply cost ----
  function renderContext(d, s) {
    var t = d.transcript, c = d.capture;
    if (d.error) body.appendChild(el('p', 'cf-dim', d.error));
    if (!t && !c) { body.appendChild(el('p', 'cf-dim', 'No transcript yet.')); }
    if (t) {
      var ctx = el('span', 'cf-inline');
      ctx.appendChild(bar(t.context.pct));
      ctx.appendChild(el('span', null, k(t.context.tokens) + ' / ' + k(t.context.window) + ' tokens (' + t.context.pct + '%)'));
      body.appendChild(kv([
        ['context', ctx],
        ['tokens', 'in ' + k(t.totals.in) + ' · out ' + k(t.totals.out) + ' · cache read ' + k(t.totals.cache_read) + ' · cache write ' + k(t.totals.cache_write)],
        ['cost', usd(t.totals.cost_usd) + ' ' + (t.totals.cost_is ? '(' + t.totals.cost_is + ')' : 'at API list prices (notional on the subscription)')],
        ['replies', t.totals.messages + ' · tool calls ' + t.tool_calls + (t.tool_errors ? ' (' + t.tool_errors + ' failed)' : '')],
        c ? ['requests', c.count + ' captured' + (c.tps ? ' · ' + c.tps + ' tok/s avg' : '') + (c.last && c.last.ttft_ms != null ? ' · first token ' + (c.last.ttft_ms / 1000).toFixed(1) + ' s' : '')] : null,
        ['compactions', t.compactions.length ? t.compactions.map(function (x) { return time(x.at) + ' ' + x.trigger + (x.pre != null ? ' ' + k(x.pre) + '→' + k(x.post) : ''); }).join(' · ') : 'none'],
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
    if (can(d, 'compact') && s && s.alive && !isBuild(s) && d.capturing !== undefined) {
      controlSection(d, 'compact', 'Compact');
      var row = el('div', 'cf-row');
      var focus = el('input', 'cf-input');
      focus.placeholder = d.harness === 'opencode' ? 'opencode compacts on its own terms (no focus text)' : 'optional: what the summary should keep';
      focus.disabled = d.harness === 'opencode';
      row.appendChild(focus);
      var ok = waiting(ui.id);
      var b = button('Compact now', function () {
        var f = focus.value.trim().replace(/[\r\n]+/g, ' ');
        control({ compact: f || true }, d);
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

  // ---- Model: what ran, and the tier / model / effort / agent / cap / permission controls ----
  function renderModel(d, s) {
    var t = d.transcript, c = d.capture, last = c && c.last;
    var model = (last && last.model) || (t && (t.last_model || t.model));
    body.appendChild(kv([
      ['model', shortModel(model) + (model ? '  (' + model + ')' : '')],
      ['effort', last ? last.effort || 'not sent' : 'unknown (not captured)'],
      ['thinking', last ? last.thinking || 'off' : 'unknown'],
      ['output cap', last && last.max_tokens ? k(last.max_tokens) + ' tokens' : '—'],
      ['speed', c && c.tps ? c.tps + ' output tokens/s average' : (t && t.tps ? t.tps + ' output tokens/s' : '—')],
      ['harness', d.harness || d.kind || '—'],
      ['command', d.command || '—'],
    ]));
    if (c && c.variants.length > 1) {
      section('Models by agent');
      body.appendChild(kv(c.variants.map(function (v) { return [(v.agent || v.tools + ' tools'), shortModel(v.model) + ' · ' + v.count + ' requests · ' + (v.preview || '').slice(0, 70)]; })));
    }
    if (!controllable(d, s)) return;
    var st = ui.stack || {};
    var cur = changeOf(d);
    changeLine(d);

    if (can(d, 'tier')) {
      controlSection(d, 'tier', 'Tiers');
      body.appendChild(tierGrid(d.harness, function (tier) { control({ tier: tier.alias }, d); }, cur.tier));
    }

    if (can(d, 'model') || can(d, 'effort')) {
      controlSection(d, 'model', 'Any model and effort');
      var row = el('div', 'cf-row');
      var models = st.models || [];
      var msel;
      if (models.length) {
        msel = el('select', 'cf-input');
        models.slice().sort(function (a, b) { return a.model.localeCompare(b.model); }).forEach(function (m) {
          var o = el('option', null, m.model + (m.cost_in != null ? ' · $' + m.cost_in + '/$' + m.cost_out : '') + (m.context ? ' · ' + k(m.context) : ''));
          o.value = m.model;
          if (m.model === (cur.model || model)) o.selected = true;
          msel.appendChild(o);
        });
      } else {
        // No model list from the harness: type one, with the stack's models as suggestions.
        msel = el('input', 'cf-input');
        msel.placeholder = d.harness === 'opencode' ? 'provider/model' : 'haiku, sonnet, opus or a full model id';
        msel.value = cur.model || '';
        var dl = el('datalist');
        dl.id = 'cf-models-' + d.harness;
        var names = tiersOf(d.harness).map(function (x) { return x.model; });
        if (d.harness === 'claude') names = names.concat(CLAUDE_MODELS);
        names.filter(function (x, i) { return names.indexOf(x) === i; }).forEach(function (m) { dl.appendChild(el('option')).value = m; });
        body.appendChild(dl);
        msel.setAttribute('list', dl.id);
      }
      var vsel = el('select', 'cf-input');
      var fillEfforts = function () {
        vsel.textContent = '';
        vsel.appendChild(el('option', null, '(default effort)')).value = '';
        var m = models.find(function (x) { return x.model === msel.value; });
        var tierHit = tiersOf(d.harness).find(function (x) { return x.model === msel.value && x.variants && x.variants.length; });
        var list = (m && m.variants && m.variants.length ? m.variants : tierHit ? tierHit.variants : d.harness === 'claude' ? EFFORTS : []);
        list.forEach(function (v) { var o = vsel.appendChild(el('option', null, v)); o.value = v; if (v === cur.effort) o.selected = true; });
      };
      msel.addEventListener('change', fillEfforts);
      fillEfforts();
      row.appendChild(msel);
      if (can(d, 'effort')) row.appendChild(vsel);
      row.appendChild(button('Use', function () {
        var ch = {};
        if (msel.value.trim()) ch.model = msel.value.trim();
        if (can(d, 'effort')) ch.effort = vsel.value || null;
        control(ch, d);
      }, 'primary'));
      body.appendChild(row);
      if (st.models === undefined && d.harness === 'opencode') body.appendChild(el('p', 'cf-dim', 'Loading the model list…'));
    }

    if (can(d, 'maxTokens')) {
      controlSection(d, 'maxTokens', 'Output cap per reply (tokens)');
      var mrow = el('div', 'cf-row');
      var mt = el('input', 'cf-input');
      mt.type = 'number'; mt.min = '256'; mt.placeholder = 'none';
      mt.value = cur.maxTokens || '';
      mrow.appendChild(mt);
      mrow.appendChild(button('Set', function () { control({ maxTokens: mt.value ? Number(mt.value) : null }, d); }));
      body.appendChild(mrow);
    }

    if (can(d, 'agent')) {
      controlSection(d, 'agent', 'Agent (its own prompt, tools and permissions)');
      var arow = el('div', 'cf-row');
      var active = cur.agent || (t && t.agent);
      if (st.agents && st.agents.length) {
        st.agents.forEach(function (a) {
          var b = button(a.name, function () { control({ agent: a.name }, d); }, active === a.name ? 'primary' : '');
          b.title = a.description || '';
          arow.appendChild(b);
        });
      } else {
        var ain = el('input', 'cf-input');
        ain.placeholder = 'an agent name (e.g. one from .claude/agents)';
        ain.value = cur.agent || '';
        arow.appendChild(ain);
        arow.appendChild(button('Use', function () { control({ agent: ain.value.trim() || null }, d); }));
      }
      if (cur.agent) arow.appendChild(button('Default agent', function () { control({ agent: null }, d); }));
      body.appendChild(arow);
    }

    if (can(d, 'permissionMode')) {
      controlSection(d, 'permissionMode', 'Permission mode');
      var prow = el('div', 'cf-row');
      var pick = null;
      prow.appendChild(select(null, MODES, cur.permissionMode, function (v) { pick = v; }));
      prow.appendChild(button('Use', function () { if (pick) control({ permissionMode: pick }, d); }));
      body.appendChild(prow);
    }
    body.appendChild(el('p', 'cf-dim', d.harness === 'opencode'
      ? 'Live changes take effect from the next message. opencode\'s own header keeps showing the model it picked; the footer here shows the model that answered.'
      : 'Why a restart: Claude Code\'s own /model and /effort also change your default for every new session.'));
  }
  // The stack's tiers for one harness as buttons: label, perf, price, context, note (ia3-1's picker).
  function tierGrid(harness, onPick, activeAlias) {
    var grid = el('div', 'cf-tiers');
    var tiers = tiersOf(harness);
    if (!tiers.length) { grid.appendChild(el('p', 'cf-dim', 'No ' + harness + ' tiers in the model stack.')); return grid; }
    tiers.forEach(function (t) {
      var b = el('button', 'cf-tier' + (t.available === false ? ' off' : '') + (activeAlias && t.alias === activeAlias ? ' active' : ''));
      b.disabled = t.available === false || ui.busy;
      if (t.why) b.title = t.why;
      b.appendChild(el('strong', null, t.label + (t.perf != null ? ' · ' + t.perf + ' perf' : '')));
      b.appendChild(el('span', null, (t.cost_in != null ? '$' + t.cost_in + ' / $' + t.cost_out + ' per 1M' : 'price unknown') + ' · ' + (t.context ? k(t.context) + ' ctx' : '? ctx')));
      b.appendChild(el('span', 'cf-dim', (t.name || t.model) + (t.thinking ? ' · thinking ' + t.thinking : '') + (t.maxTokens ? ' · max ' + k(t.maxTokens) + ' out' : '') + (t.default ? ' · default' : '') + (t.note ? ' — ' + t.note : '') + (t.available === false ? ' (' + (t.why || 'not available here') + ')' : '')));
      b.addEventListener('click', function () { onPick(t); });
      grid.appendChild(b);
    });
    return grid;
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

  // ---- Prompt: the system prompt verbatim; an own prompt instead of the harness's, text appended to it ----
  function renderPrompt(d, s) {
    var c = d.capture;
    if (!c || !c.variants.length) noCapture(d, s);
    else {
      var row = el('div', 'cf-row');
      row.appendChild(variantPicker(c));
      var v = ui.detail[ui.variant];
      if (v) row.appendChild(copyButton(v.system));
      body.appendChild(row);
      if (!v) { loadVariant(ui.variant); body.appendChild(el('p', 'cf-dim', 'Loading…')); }
      else {
        body.appendChild(el('p', 'cf-dim', v.system_chars.toLocaleString() + ' characters · ≈' + k(v.system_tokens_est) + ' tokens · exactly as sent on the latest request of this agent' + (v.prompt_mode ? ' · ' + v.prompt_mode : '')));
        body.appendChild(el('pre', 'cf-pre', v.system));
      }
    }
    if (!controllable(d, s)) return;
    var cur = changeOf(d);
    if (can(d, 'systemPrompt')) {
      controlSection(d, 'systemPrompt', 'Replace the whole system prompt');
      var sta = el('textarea', 'cf-textarea');
      sta.value = cur.systemPrompt || '';
      sta.placeholder = 'Your own system prompt instead of the harness\'s (ia3-1\'s --system-prompt). The main agent only; helper calls keep theirs. Empty = the harness\'s own.';
      body.appendChild(sta);
      var srow = el('div', 'cf-row');
      srow.appendChild(button('Apply', function () { control({ systemPrompt: sta.value || null }, d); }, 'primary'));
      if (cur.systemPrompt) srow.appendChild(button('Back to the harness\'s prompt', function () { control({ systemPrompt: null }, d); }));
      body.appendChild(srow);
    }
    if (can(d, 'appendPrompt')) {
      controlSection(d, 'appendPrompt', 'Append to the system prompt');
      var ota = el('textarea', 'cf-textarea');
      ota.value = cur.appendPrompt || '';
      ota.placeholder = 'Text added after the system prompt (yours, or the harness\'s own). Empty = none.';
      body.appendChild(ota);
      body.appendChild(button('Apply', function () { control({ appendPrompt: ota.value || null }, d); }, 'primary'));
    }
  }

  // ---- Tools: the list the model was offered, as TypeScript, which were used, and on/off ----
  function renderTools(d, s) {
    var c = d.capture, t = d.transcript, v = null;
    if (!c || !c.variants.length) noCapture(d, s);
    else {
      var row = el('div', 'cf-row');
      row.appendChild(variantPicker(c));
      v = ui.detail[ui.variant];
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
    if (!can(d, 'tools') || !controllable(d, s)) return;
    controlSection(d, 'tools', 'Tools on/off');
    var off = changeOf(d).tools || {};
    var offered = v ? v.tool_names : [];
    var all = offered.concat(Object.keys(off).filter(function (n) { return offered.indexOf(n) < 0; }));
    var boxes = el('div', 'cf-chips');
    var checks = {};
    all.forEach(function (n) {
      var lab = el('label', 'cf-chip');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = off[n] !== false;
      checks[n] = cb;
      lab.appendChild(cb);
      lab.appendChild(document.createTextNode(' ' + n));
      boxes.appendChild(lab);
    });
    body.appendChild(boxes);
    var more = el('input', 'cf-input');
    more.placeholder = d.harness === 'claude' ? 'more to switch off, comma-separated: e.g. WebFetch, Bash(rm:*)' : 'more to switch off, comma-separated tool names';
    var r2 = el('div', 'cf-row');
    r2.appendChild(more);
    body.appendChild(r2);
    body.appendChild(button('Apply', function () {
      var map = {};
      Object.keys(checks).forEach(function (n) { if (!checks[n].checked) map[n] = false; });
      more.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean).forEach(function (n) { map[n] = false; });
      control({ tools: Object.keys(map).length ? map : null }, d);
    }, 'primary'));
  }

  // ---- Memory & skills: what the harness loaded between calls (view only) ----
  var HOW = { loaded: 'loaded at start', nested: 'loaded when it touched that folder', read: 'read by the agent', 'system prompt': 'in the system prompt' };
  function renderMemory(d) {
    var m = d.memory;
    body.appendChild(el('p', 'cf-dim', 'Between calls: the instruction and memory files the harness put in the context (CLAUDE.md, AGENTS.md, the auto-memory MEMORY.md), the ones the agent read or wrote, and the skills it was offered and used. Detected from ' + (d.harness === 'opencode' ? 'the captured system prompt, tools and skill calls.' : 'the transcript.')));
    if (!m) { body.appendChild(el('p', 'cf-dim', d.harness === 'opencode' ? 'Nothing captured yet: the system prompt arrives with the first model call.' : 'No transcript yet.')); return; }
    section('Memory · ' + m.files.length + ' file' + (m.files.length === 1 ? '' : 's') + (m.loaded_tokens_est ? ' · ≈' + k(m.loaded_tokens_est) + ' tokens in the context' : ''));
    if (!m.files.length) body.appendChild(el('p', 'cf-dim', 'None detected.'));
    else body.appendChild(kv(m.files.map(function (f) {
      var v = el('span');
      v.appendChild(el('span', 'cf-mono', f.path));
      // The kind is the row's label already; the detail says how it got there and its size.
      v.appendChild(el('span', 'cf-dim', ' · ' + (HOW[f.how] || f.how) + (f.chars != null ? ' · ' + f.chars.toLocaleString() + ' chars ≈' + k(f.tokens_est) + ' tokens' : '') + (f.count > 1 ? ' · ×' + f.count : '')));
      return [f.kind, v];
    })));
    if (m.written && m.written.length) {
      section('Memory written by the agent');
      body.appendChild(kv(m.written.map(function (w) { return [w.tool + (w.count > 1 ? ' ×' + w.count : ''), w.path]; })));
    }
    var sk = m.skills || { available: [], invoked: [] };
    section('Skills · ' + sk.available.length + ' offered · ' + sk.invoked.length + ' used');
    if (sk.invoked.length) {
      var used = el('div', 'cf-chips');
      sk.invoked.forEach(function (x) { used.appendChild(el('span', 'cf-chip used', x.name + (x.count > 1 ? ' ×' + x.count : ''))); });
      body.appendChild(used);
    }
    // Offered and not used (a used skill is the highlighted chip above, not listed twice).
    var unused = sk.available.filter(function (n) { return !sk.invoked.some(function (x) { return x.name === n; }); });
    if (unused.length) {
      var avail = el('div', 'cf-chips');
      unused.forEach(function (n) { avail.appendChild(el('span', 'cf-chip', n)); });
      body.appendChild(avail);
    } else if (!sk.available.length) body.appendChild(el('p', 'cf-dim', 'No skill listing seen (a Build run starts with slash commands and user skills off).'));
  }

  document.addEventListener('keydown', function (e) { if (ui.open && e.key === 'Escape') closePanel(); });
})();
