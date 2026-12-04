/* The critical-path view (src/pages/cpm.ts computes the schedule into `page.cpm`; this only draws it).
 * page.client.js calls window.PlanCpm.render(container, page, state) for /pages/<slug>/cpm and for the
 * export's #cpm tab, so this file is loaded (and inlined, comments stripped) before it. The dashboard's
 * Plan tab calls it too, for its Critical path view over the board's cards (index.html, `{cpm}` from GET
 * api/plan/cpm), with `opts`:
 *   opts.edit(task)     the task's detail gets an "Edit estimate and after" button that calls it
 *   opts.open(task)     …and a "Show on the board" link
 *   opts.note(task)     a line of text under the detail's title (where the estimate comes from)
 *
 *   summary    projected finish against the deadline, the critical path's length and its tasks, tasks
 *              with no estimate, loops and links that were ignored
 *   network    activity-on-node: one box per task in the classic layout
 *                 ES | duration | EF
 *                 title, #card · owner · status
 *                 LS |  slack   | LF
 *              columns by dependency depth (left to right), rows ordered to follow their predecessors;
 *              arrows say "lag 2h" / "lead 2h" when not zero; the critical path is red. Drag to pan,
 *              Ctrl/⌘ + wheel or the buttons to zoom, Fit to see it all.
 *   timeline   a Gantt: bars from ES to EF, the slack as a faded tail to LF, a deadline line, a now line
 *              and the projected finish, critical bars red, the links as thin elbows.
 *
 * Both views share the owner filter (others are dimmed, not removed, so the paths stay readable) and
 * "Hide done". `state` lives on the root between the page's 30 s refreshes: view, owner, zoom, pan, pick.
 * Uses the page's CSS tokens (--pg-*, light and dark); textContent and createElement only. */
(function () {
  'use strict';

  var SVG = 'http://www.w3.org/2000/svg';
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var DAY_MS = 86400000;
  var STATUS_LABEL = { doing: 'In progress', next: 'Next', blocked: 'Blocked', todo: 'Backlog', done: 'Done', inbox: 'Backlog', on_me: 'Blocked — on me', waiting: 'Blocked — waiting on others', open: 'Open' };

  var NODE_W = 220, NODE_H = 104, GAP_X = 72, GAP_Y = 24, PAD = 24, TOP = 52, ROW_T = 22, ROW_B = 22;
  var ROW_H = 26, AXIS_H = 38, LABEL_W = 300;

  var STYLE = [
    '.pg.wide{max-width:1400px;}',
    '.pg .tabs{display:flex;gap:4px;margin:6px 0 14px;border-bottom:1px solid var(--pg-line);}',
    '.pg .tab{border:0;border-bottom:2px solid transparent;background:none;color:var(--pg-muted);font:inherit;font-size:13px;font-weight:600;padding:6px 12px;margin-bottom:-1px;cursor:pointer;text-decoration:none;}',
    '.pg .tab.on{color:var(--pg-ink);border-bottom-color:var(--pg-accent);}',
    '.pg .tab:hover{color:var(--pg-ink);}',
    '.cpm .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px;}',
    '.cpm .tile{background:var(--pg-panel);border:1px solid var(--pg-line);border-radius:10px;padding:10px 14px;}',
    '.cpm .tile .k{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--pg-muted);}',
    '.cpm .tile .v{font-size:20px;font-weight:650;line-height:1.3;margin:2px 0;}',
    '.cpm .tile .s{font-size:12px;color:var(--pg-muted);}',
    '.cpm .tile.bad .v,.cpm .tile .bad{color:var(--pg-bad);}.cpm .tile.ok .s b{color:var(--pg-ok);}',
    '.cpm .tile.warn .v{color:var(--pg-warn);}',
    '.cpm .chain{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin:10px 0 0;font-size:12px;}',
    '.cpm .chain .lbl{font-weight:600;color:var(--pg-muted);margin-right:4px;}',
    '.cpm .cc{border:1px solid color-mix(in srgb,var(--pg-bad) 45%,transparent);background:color-mix(in srgb,var(--pg-bad) 10%,transparent);color:var(--pg-ink);border-radius:999px;padding:1px 9px;cursor:pointer;font:inherit;font-size:12px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.cpm .cc:hover{border-color:var(--pg-bad);}',
    '.cpm .arr{color:var(--pg-bad);}',
    '.cpm .warns{margin:10px 0 0;font-size:12px;color:var(--pg-muted);}',
    '.cpm .warns div{margin:2px 0;}.cpm .warns b{color:var(--pg-warn);}',
    '.cpm .ctl{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:18px 0 8px;font-size:13px;}',
    '.cpm .seg{display:inline-flex;border:1px solid var(--pg-line);border-radius:8px;overflow:hidden;}',
    '.cpm .seg button{border:0;background:var(--pg-panel);color:var(--pg-muted);font:inherit;font-size:13px;padding:4px 12px;cursor:pointer;}',
    '.cpm .seg button+button{border-left:1px solid var(--pg-line);}',
    '.cpm .seg button.on{background:var(--pg-accent);color:var(--pg-panel);}',
    '.cpm select{font:inherit;font-size:13px;background:var(--pg-panel);color:var(--pg-ink);border:1px solid var(--pg-line);border-radius:6px;padding:3px 6px;}',
    '.cpm label{display:inline-flex;align-items:center;gap:5px;color:var(--pg-ink);cursor:pointer;}',
    '.cpm .zoom{display:inline-flex;gap:4px;margin-left:auto;}',
    '.cpm .zoom button{min-width:30px;border:1px solid var(--pg-line);background:var(--pg-panel);color:var(--pg-ink);border-radius:6px;font:inherit;font-size:13px;padding:2px 8px;cursor:pointer;}',
    '.cpm .stage{position:relative;background:var(--pg-panel);border:1px solid var(--pg-line);border-radius:10px;overflow:hidden;}',
    '.cpm .net{height:72vh;min-height:380px;cursor:grab;touch-action:none;}',
    '.cpm .net.drag{cursor:grabbing;}',
    '.cpm .net svg{display:block;width:100%;height:100%;user-select:none;}',
    '.cpm .nd{cursor:pointer;}',
    '.cpm .nd .box{fill:var(--pg-panel);stroke:var(--pg-line);stroke-width:1.4;}',
    '.cpm .nd .grid{stroke:var(--pg-line);stroke-width:1;}',
    '.cpm .nd .band{fill:var(--pg-band);}',
    '.cpm .nd text{fill:var(--pg-ink);font-size:10.5px;font-family:inherit;}',
    '.cpm .nd .tt{font-size:12px;font-weight:600;}',
    '.cpm .nd .mt{fill:var(--pg-muted);font-size:10.5px;}',
    '.cpm .nd .cap{fill:var(--pg-muted);font-size:8px;letter-spacing:.04em;}',
    '.cpm .nd .fl{font-weight:650;}',
    '.cpm .nd.crit .box{stroke:var(--pg-bad);stroke-width:2.6;}',
    '.cpm .nd.crit .fl{fill:var(--pg-bad);}',
    '.cpm .nd.done .box{stroke-dasharray:4 3;}',
    '.cpm .nd.done text{fill:var(--pg-muted);}',
    '.cpm .nd.done .chk{fill:var(--pg-ok);font-weight:650;}',
    '.cpm .nd .miss{fill:var(--pg-warn);font-weight:650;}',
    '.cpm .nd.loop .box{stroke:var(--pg-warn);stroke-width:2.2;}',
    '.cpm .nd.sel .box{stroke:var(--pg-accent);stroke-width:3;}',
    '.cpm .nd:focus{outline:none;}.cpm .nd:focus .box{stroke:var(--pg-accent);}',
    '.cpm .lvl{fill:var(--pg-band);opacity:.55;}',
    '.cpm .lvt{fill:var(--pg-muted);font-size:12px;font-weight:600;letter-spacing:.03em;}',
    '.cpm .ed path{fill:none;stroke:var(--pg-plan);stroke-width:1.5;}',
    '.cpm .ed.crit path{stroke:var(--pg-bad);stroke-width:2.6;}',
    '.cpm .ed.fromdone path{stroke-dasharray:4 3;}',
    '.cpm .ed.hl path{stroke:var(--pg-accent);stroke-width:2.6;}',
    '.cpm .ed text{font-size:10.5px;fill:var(--pg-ink);paint-order:stroke;stroke:var(--pg-panel);stroke-width:3px;font-weight:600;}',
    '.cpm .ed.crit text{fill:var(--pg-bad);}',
    '.cpm .dim{opacity:.16;}',
    '.cpm .mk-n{fill:var(--pg-plan);}.cpm .mk-c{fill:var(--pg-bad);}.cpm .mk-h{fill:var(--pg-accent);}',
    '.cpm .tl{display:flex;max-height:72vh;overflow:auto;}',
    '.cpm .tl .lab{flex:none;width:' + LABEL_W + 'px;position:sticky;left:0;z-index:2;background:var(--pg-panel);border-right:1px solid var(--pg-line);}',
    '.cpm .tl .lab .hd{height:' + AXIS_H + 'px;border-bottom:1px solid var(--pg-line);font-size:11px;font-weight:600;color:var(--pg-muted);padding:12px 10px 0;text-transform:uppercase;letter-spacing:.04em;position:sticky;top:0;background:var(--pg-panel);z-index:3;}',
    '.cpm .tl .row{height:' + ROW_H + 'px;display:flex;align-items:center;gap:6px;padding:0 10px;font-size:12px;border-bottom:1px solid color-mix(in srgb,var(--pg-line) 50%,transparent);cursor:pointer;white-space:nowrap;}',
    '.cpm .tl .row .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;}',
    '.cpm .tl .row .o{flex:none;max-width:90px;overflow:hidden;text-overflow:ellipsis;font-size:11px;color:var(--pg-muted);}',
    '.cpm .tl .row.crit .t{font-weight:650;color:var(--pg-bad);}',
    '.cpm .tl .row.done .t{color:var(--pg-muted);text-decoration:line-through;}',
    '.cpm .tl .row.sel{background:color-mix(in srgb,var(--pg-accent) 12%,transparent);}',
    '.cpm .tl .chart{flex:1;min-width:0;}',
    '.cpm .tl svg{display:block;}',
    '.cpm .gx{stroke:var(--pg-line);stroke-width:1;}',
    '.cpm .gday{fill:var(--pg-band);}',
    '.cpm .gax text{fill:var(--pg-muted);font-size:10.5px;}',
    '.cpm .gax .mo{fill:var(--pg-ink);font-weight:600;}',
    '.cpm .bar{fill:var(--pg-accent);}',
    '.cpm .bar.crit{fill:var(--pg-bad);}',
    '.cpm .bar.done{fill:var(--pg-ok);opacity:.55;}',
    '.cpm .bar.miss{fill-opacity:.7;stroke:var(--pg-warn);stroke-width:1;stroke-dasharray:4 3;}',
    '.cpm .slack{fill:var(--pg-accent);opacity:.22;}',
    '.cpm .late{stroke:var(--pg-bad);stroke-width:2;stroke-dasharray:2 2;}',
    '.cpm .gl{fill:var(--pg-muted);font-size:10.5px;}',
    '.cpm .gdep{fill:none;stroke:var(--pg-plan);stroke-width:1;opacity:.6;}',
    '.cpm .gdep.crit{stroke:var(--pg-bad);opacity:.9;stroke-width:1.4;}',
    '.cpm .grow.sel rect.hit{fill:color-mix(in srgb,var(--pg-accent) 12%,transparent);}',
    '.cpm rect.hit{fill:transparent;}',
    '.cpm .vl{stroke-width:1.6;}.cpm .vl.dl{stroke:var(--pg-bad);stroke-dasharray:6 4;}.cpm .vl.now{stroke:var(--pg-accent);}.cpm .vl.fin{stroke:var(--pg-ink);stroke-dasharray:2 3;}',
    '.cpm .vt{font-size:10.5px;font-weight:650;paint-order:stroke;stroke:var(--pg-panel);stroke-width:3px;}',
    '.cpm .vt.dl{fill:var(--pg-bad);}.cpm .vt.now{fill:var(--pg-accent);}.cpm .vt.fin{fill:var(--pg-ink);}',
    '.cpm .ckey{display:flex;flex-wrap:wrap;align-items:center;gap:6px 18px;margin:8px 0 0;font-size:12px;color:var(--pg-muted);}',
    '.cpm .ckey .anat{display:inline-grid;grid-template-columns:repeat(3,auto);border:1px solid var(--pg-line);border-radius:4px;font-size:10px;line-height:1.5;}',
    '.cpm .ckey .anat span{padding:0 6px;text-align:center;border-right:1px solid var(--pg-line);}',
    '.cpm .ckey .anat span:nth-child(3n){border-right:0;}',
    '.cpm .ckey .anat .mid{grid-column:1 / span 3;border-top:1px solid var(--pg-line);border-bottom:1px solid var(--pg-line);border-right:0;font-weight:600;color:var(--pg-ink);}',
    '.cpm .ckey i{display:inline-block;width:22px;height:0;border-top:2.6px solid var(--pg-bad);vertical-align:middle;margin-right:5px;}',
    '.cpm .ckey i.sl{border-top:6px solid color-mix(in srgb,var(--pg-accent) 30%,transparent);}',
    '.cpm .ckey i.dl{border-top:2px dashed var(--pg-bad);}',
    '.cpm .ckey i.nw{border-top:2px solid var(--pg-accent);}',
    '.cpm .det{margin-top:10px;background:var(--pg-panel);border:1px solid var(--pg-line);border-radius:10px;padding:10px 14px;}',
    '.cpm .det h3{margin:0 0 2px;font-size:15px;}',
    '.cpm .det .x{float:right;border:0;background:none;color:var(--pg-muted);font-size:18px;cursor:pointer;}',
    '.cpm .det dl{display:grid;grid-template-columns:max-content 1fr max-content 1fr;gap:2px 14px;margin:8px 0;font-size:13px;}',
    '.cpm .det dt{color:var(--pg-muted);}.cpm .det dd{margin:0;}',
    '.cpm .det ul{margin:4px 0;padding-left:18px;font-size:13px;}',
    '.cpm .det a{cursor:pointer;}',
    '.cpm .det .acts{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px;}',
    '.cpm .det .acts button{border:1px solid var(--pg-line);background:var(--pg-panel);color:var(--pg-ink);border-radius:6px;font:inherit;font-size:13px;padding:3px 10px;cursor:pointer;}',
    '.cpm .det .acts button:hover{border-color:var(--pg-accent);}',
    '.cpm .empty{padding:24px;color:var(--pg-muted);text-align:center;}',
    '@media (max-width:640px){.cpm .det dl{grid-template-columns:max-content 1fr;}.cpm .zoom{margin-left:0;}.cpm .tl .lab{width:170px;}}',
  ].join('');

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function sv(tag, attrs, text) {
    var e = document.createElementNS(SVG, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, String(attrs[k]));
    if (text != null) e.textContent = String(text);
    return e;
  }
  function clear(e) { while (e.firstChild) e.removeChild(e.firstChild); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /** "4h", "1.5d", "30m", "-2h": days once it is at least one working day (src/pages/cpm.ts formatHours). */
  function fmtH(h, hpd) {
    if (h == null || !isFinite(h)) return '—';
    var sign = h < 0 ? '-' : '';
    var a = Math.abs(h);
    var trim = function (x) { return String(Math.round(x * 10) / 10); };
    if (a > 0 && a < 1) return sign + Math.round(a * 60) + 'm';
    if (a >= hpd) return sign + trim(a / hpd) + 'd';
    return sign + trim(a) + 'h';
  }
  /** "Dec 4 14:00", the reader's local time. */
  function fmtAt(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return MON[d.getMonth()] + ' ' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtDay(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return DOW[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate() + ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function lagText(lag, hpd) { return lag > 0 ? 'lag ' + fmtH(lag, hpd) : lag < 0 ? 'lead ' + fmtH(-lag, hpd) : ''; }
  /** A title cut into at most `lines` lines of about `width` characters, the last one ellipsised. */
  function wrapText(s, width, lines) {
    var words = String(s || '').split(/\s+/).filter(Boolean);
    var out = [];
    var cur = '';
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (w.length > width) w = w.slice(0, width - 1) + '…';
      if (!cur) cur = w;
      else if ((cur + ' ' + w).length <= width) cur += ' ' + w;
      else {
        out.push(cur);
        cur = w;
        if (out.length === lines) break;
      }
    }
    if (out.length < lines && cur) out.push(cur);
    if (out.length === lines && (out.join(' ').length < words.join(' ').length)) {
      var last = out[lines - 1];
      out[lines - 1] = (last.length > width - 1 ? last.slice(0, width - 1) : last) + '…';
    }
    return out;
  }
  function statusWord(t) { return t.done ? 'Done' : STATUS_LABEL[t.status] || t.status || ''; }
  function ownerKey(t) { return t.owner || ''; }

  // ------------------------------------------------------------- layout ----
  /**
   * Columns by depth among the visible tasks (longest chain of visible predecessors), rows ordered by
   * the mean row of their predecessors so arrows run mostly straight; first column by earliest start.
   * A level taller than `cap` rows wraps into several columns side by side (one band per level), so
   * ~100 tasks with few links do not make one endless strip.
   */
  function layout(tasks, byCard) {
    var vis = {};
    tasks.forEach(function (t) { vis[t.card] = t; });
    var depth = {};
    var visiting = {};
    function d(c) {
      if (depth[c] != null) return depth[c];
      if (visiting[c]) return 0;
      visiting[c] = 1;
      var best = 0;
      (byCard[c].preds || []).forEach(function (p) { if (vis[p.card]) best = Math.max(best, d(p.card) + 1); });
      visiting[c] = 0;
      depth[c] = best;
      return best;
    }
    tasks.forEach(function (t) { d(t.card); });
    var cols = [];
    tasks.forEach(function (t) { (cols[depth[t.card]] = cols[depth[t.card]] || []).push(t); });
    var rowOf = {};
    var pos = {};
    var maxRows = 0;
    var cap = Math.max(10, Math.ceil(Math.sqrt(tasks.length) * 1.6));
    var x = PAD;
    var levels = [];
    for (var ci = 0; ci < cols.length; ci++) {
      var col = cols[ci] || [];
      col.forEach(function (t) {
        var ps = (t.preds || []).filter(function (p) { return vis[p.card] && rowOf[p.card] != null; });
        t.__bary = ps.length ? ps.reduce(function (s, p) { return s + rowOf[p.card]; }, 0) / ps.length : null;
      });
      col.sort(function (a, b) {
        var ba = a.__bary, bb = b.__bary;
        if (ba != null && bb != null && ba !== bb) return ba - bb;
        if ((ba == null) !== (bb == null)) return ba == null ? 1 : -1;
        if (a.critical !== b.critical) return a.critical ? -1 : 1;
        return a.es - b.es || a.card - b.card;
      });
      var sub = Math.max(1, Math.ceil(col.length / cap));
      var per = Math.ceil(col.length / sub);
      var x0 = x;
      col.forEach(function (t, i) {
        var sc = Math.floor(i / per);
        rowOf[t.card] = i % per;
        pos[t.card] = { x: x0 + sc * (NODE_W + GAP_X / 3), y: TOP + (i % per) * (NODE_H + GAP_Y) };
        delete t.__bary;
      });
      if (col.length) {
        var w = sub * NODE_W + (sub - 1) * (GAP_X / 3);
        levels.push({ n: ci, x: x0, w: w, count: col.length });
        x = x0 + w + GAP_X;
      }
      maxRows = Math.max(maxRows, Math.min(per, col.length));
    }
    return { pos: pos, levels: levels, width: x - GAP_X + PAD, height: TOP + Math.max(1, maxRows) * (NODE_H + GAP_Y) - GAP_Y + PAD };
  }

  // ------------------------------------------------------------- render ----
  function render(container, page, state, opts) {
    state = state || {};
    opts = opts || {};
    if (!document.getElementById('cpm-style')) {
      var st = el('style');
      st.id = 'cpm-style';
      st.textContent = STYLE;
      document.head.appendChild(st);
    }
    var c = page.cpm;
    var box = el('div', 'cpm');
    container.appendChild(box);
    if (!c || c.error) {
      box.appendChild(el('p', 'empty', 'The critical path could not be computed' + (c && c.error ? ': ' + c.error : '.')));
      return box;
    }
    var hpd = c.hoursPerDay || 8;
    var byCard = {};
    c.tasks.forEach(function (t) { byCard[t.card] = t; });
    function name(card) { var t = byCard[card]; return '#' + card + (t ? ' ' + t.title : ''); }
    var openCount = c.tasks.filter(function (t) { return !t.done; }).length;
    var doneCount = c.tasks.length - openCount;
    if (state.hideDone == null) state.hideDone = openCount > 0 && doneCount > 0;
    if (!state.view) state.view = 'network';

    // ---- summary
    var tiles = el('div', 'tiles');
    function tile(cls, k, v, s) {
      var t = el('div', 'tile' + (cls ? ' ' + cls : ''));
      t.appendChild(el('div', 'k', k));
      t.appendChild(el('div', 'v', v));
      if (s) t.appendChild(typeof s === 'string' ? el('div', 's', s) : s);
      tiles.appendChild(t);
      return t;
    }
    if (!openCount) tile('ok', 'Projected finish', c.tasks.length ? 'Every task is done' : 'No tasks', c.tasks.length ? 'last closed ' + fmtDay(c.finish) : null);
    else {
      var fs = el('div', 's');
      if (c.deadline) {
        var b = el('b', c.late ? 'bad' : null, c.late ? fmtH(-c.marginH, hpd) + ' late' : fmtH(c.marginH, hpd) + ' ahead');
        fs.appendChild(b);
        fs.appendChild(document.createTextNode(' of the deadline, ' + fmtDay(c.deadline)));
      } else fs.textContent = 'No deadline set (the page\'s "deadline")';
      tile(c.late ? 'bad' : c.deadline ? 'ok' : '', 'Projected finish', fmtDay(c.finish), fs);
    }
    var path0 = c.paths && c.paths[0];
    tile('', 'Critical path', path0 ? fmtH(path0.hours, hpd) : '—',
      path0 ? path0.cards.length + ' task' + (path0.cards.length === 1 ? '' : 's') + ' · ' + fmtH(c.remainingH, hpd) + ' of work left to the finish' + (c.paths.length > 1 ? ' · ' + (c.pathsTruncated ? c.paths.length + '+' : c.paths.length) + ' critical paths' : '') : 'nothing left open');
    var miss = c.missingEstimates || [];
    tile(miss.length ? 'warn' : '', 'Missing estimates', String(miss.length), miss.length ? 'each counted as ' + fmtH(c.defaultEstimate, hpd) + ': ' + miss.slice(0, 8).map(function (m) { return '#' + m; }).join(', ') + (miss.length > 8 ? '…' : '') : 'every task has an estimate');
    box.appendChild(tiles);

    if (path0) {
      var chain = el('div', 'chain');
      chain.appendChild(el('span', 'lbl', 'Critical path:'));
      path0.cards.forEach(function (card, i) {
        if (i) chain.appendChild(el('span', 'arr', '→'));
        var t = byCard[card];
        var b2 = el('button', 'cc', '#' + card + ' ' + t.title + ' · ' + fmtH(t.duration, hpd));
        b2.type = 'button';
        b2.title = name(card) + (t.owner ? ' (' + t.owner + ')' : '') + ', ' + fmtAt(t.esAt) + ' → ' + fmtAt(t.efAt);
        b2.addEventListener('click', function () { pick(card, true); });
        chain.appendChild(b2);
      });
      box.appendChild(chain);
    }
    var warns = el('div', 'warns');
    (c.cycles || []).forEach(function (cy) {
      var w = el('div');
      w.appendChild(el('b', null, 'Loop: '));
      w.appendChild(document.createTextNode(cy.map(function (x) { return '#' + x; }).join(' → ') + ' (the last link is ignored; remove it from "after" or the Blocked lane)'));
      warns.appendChild(w);
    });
    var ign = c.ignored || [];
    if (ign.length) {
      var wi = el('div');
      wi.appendChild(el('b', null, 'Ignored links: '));
      wi.appendChild(document.createTextNode(ign.slice(0, 10).map(function (x) { return '#' + x.card + ' after #' + x.on + ' (' + x.why + ')'; }).join(' · ') + (ign.length > 10 ? ' · …' : '')));
      warns.appendChild(wi);
    }
    var model = el('div', null, 'Times assume ' + hpd + ' working hours per calendar day, spread over the whole day; done tasks sit at their close time, open ones start no earlier than now. Start ' + fmtDay(c.start) + '.');
    warns.appendChild(model);
    box.appendChild(warns);

    // ---- controls
    var ctl = el('div', 'ctl');
    var seg = el('div', 'seg');
    [['network', 'Network'], ['timeline', 'Timeline']].forEach(function (v) {
      var b3 = el('button', state.view === v[0] ? 'on' : null, v[1]);
      b3.type = 'button';
      b3.setAttribute('data-view', v[0]);
      b3.addEventListener('click', function () { state.view = v[0]; redraw(); });
      seg.appendChild(b3);
    });
    ctl.appendChild(seg);
    var owners = [];
    c.tasks.forEach(function (t) { var o = ownerKey(t); if (owners.indexOf(o) < 0) owners.push(o); });
    owners.sort(function (a, b) { return a === '' ? 1 : b === '' ? -1 : a.localeCompare(b); });
    if (owners.length > 1 || (owners.length === 1 && owners[0] !== '')) {
      var lab = el('label', null, 'Owner ');
      var sel = el('select');
      var all = el('option', null, 'Everyone');
      all.value = '*';
      sel.appendChild(all);
      owners.forEach(function (o) {
        var op = el('option', null, o || 'No owner');
        op.value = o;
        sel.appendChild(op);
      });
      sel.value = state.owner == null ? '*' : state.owner;
      sel.addEventListener('change', function () { state.owner = sel.value === '*' ? null : sel.value; redraw(); });
      lab.appendChild(sel);
      ctl.appendChild(lab);
    }
    if (doneCount) {
      var hl = el('label');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!state.hideDone;
      cb.addEventListener('change', function () { state.hideDone = !!cb.checked; state.fitted = false; redraw(); });
      hl.appendChild(cb);
      hl.appendChild(document.createTextNode('Hide done (' + doneCount + ')'));
      ctl.appendChild(hl);
    }
    var zoom = el('div', 'zoom');
    function zbtn(label, title, f) {
      var b4 = el('button', null, label);
      b4.type = 'button';
      b4.title = title;
      b4.addEventListener('click', f);
      zoom.appendChild(b4);
    }
    zbtn('−', 'Zoom out', function () { zoomBy(1 / 1.25); });
    zbtn('+', 'Zoom in', function () { zoomBy(1.25); });
    zbtn('Fit', 'Fit to the window', function () { fit(true); });
    ctl.appendChild(zoom);
    box.appendChild(ctl);

    var stage = el('div', 'stage');
    box.appendChild(stage);
    var key = el('div', 'ckey');
    box.appendChild(key);
    var det = el('div', 'det');
    det.hidden = true;
    box.appendChild(det);

    function visibleTasks() { return c.tasks.filter(function (t) { return !(state.hideDone && t.done); }); }
    function ownerOn(t) { return state.owner == null || ownerKey(t) === state.owner; }

    // ---- the detail of one task
    function showDetail() {
      clear(det);
      var t = state.sel != null ? byCard[state.sel] : null;
      if (!t) { det.hidden = true; return; }
      var x = el('button', 'x', '×');
      x.title = 'Close';
      x.addEventListener('click', function () { pick(null); });
      det.appendChild(x);
      det.appendChild(el('h3', null, '#' + t.card + ' ' + t.title));
      det.appendChild(el('div', 'muted', [t.owner, statusWord(t), t.critical ? 'on the critical path' : null, t.inCycle ? 'in a loop' : null].filter(Boolean).join(' · ')));
      var note = opts.note ? opts.note(t) : null;
      if (note) det.appendChild(el('div', 'muted', note));
      if (opts.edit || opts.open) {
        var acts = el('div', 'acts');
        if (opts.edit && !t.done) {
          var eb = el('button', null, 'Edit estimate and after');
          eb.type = 'button';
          eb.addEventListener('click', function () { opts.edit(t); });
          acts.appendChild(eb);
        }
        if (opts.open) {
          var ob = el('button', null, 'Show on the board');
          ob.type = 'button';
          ob.addEventListener('click', function () { opts.open(t); });
          acts.appendChild(ob);
        }
        det.appendChild(acts);
      }
      var dl = el('dl');
      function row(k, v) { dl.appendChild(el('dt', null, k)); dl.appendChild(el('dd', null, v)); }
      row('Duration', fmtH(t.duration, hpd) + (t.estimateMissing ? ' (estimate missing: assumed)' : ''));
      row('Total float', t.done ? '—' : fmtH(t.tf, hpd));
      row('Early start', fmtAt(t.esAt));
      row('Early finish', fmtAt(t.efAt) + (t.done ? ' (closed)' : ''));
      row('Late start', fmtAt(t.lsAt));
      row('Late finish', fmtAt(t.lfAt));
      row('Free float', t.done ? '—' : fmtH(t.ff, hpd));
      row('Depth', String(t.depth));
      det.appendChild(dl);
      function list(title, items) {
        if (!items.length) return;
        det.appendChild(el('div', 'muted', title));
        var ul = el('ul');
        items.forEach(function (it) {
          var li = el('li');
          var a = el('a', null, name(it.card));
          a.addEventListener('click', function () { pick(it.card, true); });
          li.appendChild(a);
          if (it.extra) li.appendChild(document.createTextNode(' — ' + it.extra));
          ul.appendChild(li);
        });
        det.appendChild(ul);
      }
      list('After (predecessors)', (t.preds || []).map(function (p) {
        return { card: p.card, extra: [lagText(p.lag, hpd), p.source === 'blocked' ? 'from the Blocked lane' : p.source === 'both' ? 'in "after" and the Blocked lane' : null].filter(Boolean).join(', ') };
      }));
      list('Before (successors)', (t.succs || []).map(function (s) { return { card: s }; }));
      det.hidden = false;
    }

    // ---- network
    var view = null; // {svg, vp, width, height}
    function applyTransform() {
      if (!view || !view.vp) return;
      view.vp.setAttribute('transform', 'translate(' + state.tx + ',' + state.ty + ') scale(' + state.k + ')');
    }
    function stageSize() {
      var r = view && view.host ? view.host.getBoundingClientRect() : { width: 800, height: 500 };
      return { w: r.width || 800, h: r.height || 500 };
    }
    function fit(force) {
      if (state.view === 'timeline') { state.pxDay = null; redraw(); return; }
      if (!view) return;
      var s = stageSize();
      var k = Math.min(s.w / view.width, s.h / view.height, 1.2);
      if (!force) k = Math.max(k, 0.55);
      state.k = k;
      state.tx = view.width * k < s.w ? (s.w - view.width * k) / 2 : 0;
      state.ty = view.height * k < s.h ? (s.h - view.height * k) / 2 : 0;
      state.fitted = true;
      applyTransform();
    }
    function zoomBy(f, cx, cy) {
      if (state.view === 'timeline') {
        state.pxDay = Math.max(12, Math.min(800, (state.pxDay || 80) * f));
        if (state.scroll) state.scroll = { left: state.scroll.left * f, top: state.scroll.top };
        redraw();
        return;
      }
      var s = stageSize();
      if (cx == null) { cx = s.w / 2; cy = s.h / 2; }
      var k = Math.max(0.12, Math.min(3, state.k * f));
      state.tx = cx - (cx - state.tx) * (k / state.k);
      state.ty = cy - (cy - state.ty) * (k / state.k);
      state.k = k;
      applyTransform();
    }

    function drawNetwork() {
      var tasks = visibleTasks();
      var host = el('div', 'net');
      stage.appendChild(host);
      if (!tasks.length) { host.appendChild(el('p', 'empty', 'No tasks to show.')); view = null; return; }
      var lay = layout(tasks, byCard);
      var svg = sv('svg', { role: 'img', 'aria-label': 'Network diagram of the tasks, critical path in red' });
      var defs = sv('defs', {});
      [['n', 'mk-n'], ['c', 'mk-c'], ['h', 'mk-h']].forEach(function (m) {
        var mk = sv('marker', { id: 'cpm-a-' + m[0], viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
        mk.appendChild(sv('path', { d: 'M0,0 L10,5 L0,10 z', class: m[1] }));
        defs.appendChild(mk);
      });
      svg.appendChild(defs);
      var vp = sv('g', { class: 'vp' });
      svg.appendChild(vp);
      host.appendChild(svg);
      view = { host: host, svg: svg, vp: vp, width: lay.width, height: lay.height };
      var sel = state.sel != null && lay.pos[state.sel] ? state.sel : null;

      // one faint band per dependency level, labelled, behind everything
      var lg = sv('g', {});
      vp.appendChild(lg);
      lay.levels.forEach(function (l) {
        lg.appendChild(sv('rect', { class: 'lvl', x: l.x - 10, y: 8, width: l.w + 20, height: lay.height - 16, rx: 10 }));
        lg.appendChild(sv('text', { class: 'lvt', x: l.x, y: 30 }, (l.n === 0 ? 'No predecessors' : 'Level ' + (l.n + 1)) + ' · ' + l.count + ' task' + (l.count === 1 ? '' : 's')));
      });
      var eg = sv('g', {});
      vp.appendChild(eg);
      (c.edges || []).forEach(function (e) {
        var a = lay.pos[e.from], b = lay.pos[e.to];
        if (!a || !b) return;
        var ta = byCard[e.from], tb = byCard[e.to];
        var x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2, x2 = b.x - 2, y2 = b.y + NODE_H / 2;
        var dx = Math.max(28, (x2 - x1) / 2);
        var d;
        if (x2 > x1 + 4) d = 'M' + x1 + ',' + y1 + ' C' + (x1 + dx) + ',' + y1 + ' ' + (x2 - dx) + ',' + y2 + ' ' + x2 + ',' + y2;
        else d = 'M' + x1 + ',' + y1 + ' C' + (x1 + 60) + ',' + (y1 - 80) + ' ' + (x2 - 60) + ',' + (y2 - 80) + ' ' + x2 + ',' + y2;
        var hl = sel != null && (e.from === sel || e.to === sel);
        var cls = 'ed' + (e.critical ? ' crit' : '') + (ta.done ? ' fromdone' : '') + (hl ? ' hl' : '') + (!ownerOn(ta) && !ownerOn(tb) ? ' dim' : '');
        var g = sv('g', { class: cls });
        g.appendChild(sv('path', { d: d, 'marker-end': 'url(#cpm-a-' + (hl ? 'h' : e.critical ? 'c' : 'n') + ')' }));
        var lt = lagText(e.lag, hpd);
        if (lt) g.appendChild(sv('text', { x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 5, 'text-anchor': 'middle' }, lt));
        g.appendChild(sv('title', {}, '#' + e.from + ' → #' + e.to + (lt ? ' (' + lt + ')' : '') + (e.source === 'blocked' ? ', from the Blocked lane' : '') + (e.critical ? ', critical' : '')));
        eg.appendChild(g);
      });

      var ng = sv('g', {});
      vp.appendChild(ng);
      tasks.forEach(function (t) {
        var p = lay.pos[t.card];
        var cls = 'nd' + (t.critical ? ' crit' : '') + (t.done ? ' done' : '') + (t.inCycle ? ' loop' : '') + (sel === t.card ? ' sel' : '') + (!ownerOn(t) ? ' dim' : '');
        var g = sv('g', { class: cls, transform: 'translate(' + p.x + ',' + p.y + ')', tabindex: 0, 'data-card': t.card });
        var W = NODE_W, H = NODE_H, cw = W / 3;
        g.appendChild(sv('rect', { class: 'box', x: 0, y: 0, width: W, height: H, rx: 6 }));
        g.appendChild(sv('rect', { class: 'band', x: 0.7, y: 0.7, width: W - 1.4, height: ROW_T - 0.7, rx: 5 }));
        g.appendChild(sv('rect', { class: 'band', x: 0.7, y: H - ROW_B, width: W - 1.4, height: ROW_B - 0.7, rx: 5 }));
        [[0, ROW_T, W, ROW_T], [0, H - ROW_B, W, H - ROW_B], [cw, 0, cw, ROW_T], [2 * cw, 0, 2 * cw, ROW_T], [cw, H - ROW_B, cw, H], [2 * cw, H - ROW_B, 2 * cw, H]].forEach(function (l) {
          g.appendChild(sv('line', { class: 'grid', x1: l[0], y1: l[1], x2: l[2], y2: l[3] }));
        });
        function cell(col, top, text, cls2) {
          g.appendChild(sv('text', { x: cw * col + cw / 2, y: top ? 15 : H - 7, 'text-anchor': 'middle', class: cls2 || '' }, text));
        }
        cell(0, true, fmtAt(t.esAt));
        cell(1, true, fmtH(t.duration, hpd) + (t.estimateMissing ? '?' : ''), t.estimateMissing ? 'miss' : 'fl');
        cell(2, true, fmtAt(t.efAt));
        if (t.done) {
          cell(0, false, '—');
          cell(1, false, '✓ done', 'chk');
          cell(2, false, '—');
        } else {
          cell(0, false, fmtAt(t.lsAt));
          cell(1, false, 'slack ' + fmtH(t.tf, hpd), 'fl');
          cell(2, false, fmtAt(t.lfAt));
        }
        var lines = wrapText(t.title, 31, 2);
        lines.forEach(function (ln, i) { g.appendChild(sv('text', { class: 'tt', x: 8, y: ROW_T + 17 + i * 15 }, ln)); });
        var meta = ['#' + t.card, t.owner, statusWord(t)].filter(Boolean).join(' · ');
        g.appendChild(sv('text', { class: 'mt', x: 8, y: H - ROW_B - 7 }, meta.length > 36 ? meta.slice(0, 35) + '…' : meta));
        g.appendChild(sv('title', {}, '#' + t.card + ' ' + t.title + (t.owner ? ' (' + t.owner + ')' : '') +
          '\nduration ' + fmtH(t.duration, hpd) + (t.estimateMissing ? ' (estimate missing)' : '') +
          '\nES ' + fmtAt(t.esAt) + '  EF ' + fmtAt(t.efAt) +
          (t.done ? '\ndone' : '\nLS ' + fmtAt(t.lsAt) + '  LF ' + fmtAt(t.lfAt) + '\ntotal float ' + fmtH(t.tf, hpd) + ', free float ' + fmtH(t.ff, hpd)) +
          (t.critical ? '\ncritical' : '')));
        g.addEventListener('click', function () { if (!state.__dragged) pick(t.card === state.sel ? null : t.card); });
        g.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(t.card === state.sel ? null : t.card); } });
        ng.appendChild(g);
      });

      // Pan by dragging, zoom with Ctrl/⌘ + wheel (a plain wheel scrolls the page).
      var drag = null;
      host.addEventListener('pointerdown', function (ev) {
        if (ev.button != null && ev.button !== 0) return;
        drag = { x: ev.clientX, y: ev.clientY, tx: state.tx, ty: state.ty, moved: false };
        state.__dragged = false;
      });
      host.addEventListener('pointermove', function (ev) {
        if (!drag) return;
        var dx2 = ev.clientX - drag.x, dy2 = ev.clientY - drag.y;
        if (!drag.moved && Math.abs(dx2) + Math.abs(dy2) < 4) return;
        if (!drag.moved && host.setPointerCapture && ev.pointerId != null) { try { host.setPointerCapture(ev.pointerId); } catch (e) { /* gone */ } }
        drag.moved = true;
        host.classList.add('drag');
        state.tx = drag.tx + dx2;
        state.ty = drag.ty + dy2;
        applyTransform();
      });
      function end() {
        if (drag && drag.moved) { state.__dragged = true; setTimeout(function () { state.__dragged = false; }, 0); }
        drag = null;
        host.classList.remove('drag');
      }
      host.addEventListener('pointerup', end);
      host.addEventListener('pointercancel', end);
      host.addEventListener('wheel', function (ev) {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        var r = host.getBoundingClientRect();
        zoomBy(ev.deltaY < 0 ? 1.12 : 1 / 1.12, ev.clientX - r.left, ev.clientY - r.top);
      }, { passive: false });

      if (state.k == null || !state.fitted) {
        state.k = state.k || 1;
        state.tx = state.tx || 0;
        state.ty = state.ty || 0;
        requestAnimationFrame(function () { fit(false); });
      }
      applyTransform();

      var anat = el('span', 'anat');
      ['ES', 'duration', 'EF'].forEach(function (s) { anat.appendChild(el('span', null, s)); });
      anat.appendChild(el('span', 'mid', 'task · #card · owner · status'));
      ['LS', 'slack', 'LF'].forEach(function (s) { anat.appendChild(el('span', null, s)); });
      key.appendChild(anat);
      var k1 = el('span');
      k1.appendChild(el('i'));
      k1.appendChild(document.createTextNode('critical path'));
      key.appendChild(k1);
      key.appendChild(el('span', null, 'ES/EF earliest start/finish · LS/LF latest · slack = total float · "lag 2h" waits after the finish, "lead 2h" starts before it · "4h?" estimate missing · dashed box done'));
      key.appendChild(el('span', null, 'Drag to pan · Ctrl/⌘ + wheel to zoom · click a box for its detail'));
    }

    // ---- timeline
    function drawTimeline() {
      view = null;
      var tasks = visibleTasks().slice().sort(function (a, b) { return a.es - b.es || a.ef - b.ef || a.card - b.card; });
      var host = el('div', 'tl');
      stage.appendChild(host);
      if (!tasks.length) { host.appendChild(el('p', 'empty', 'No tasks to show.')); return; }
      var labels = el('div', 'lab');
      labels.appendChild(el('div', 'hd', 'Task'));
      var chart = el('div', 'chart');
      host.appendChild(labels);
      host.appendChild(chart);
      var startMs = new Date(c.start).getTime();
      var lo = Math.min(c.nowH, Math.min.apply(null, tasks.map(function (t) { return t.es; })));
      var hi = Math.max(c.finishH, c.deadlineH == null ? -Infinity : c.deadlineH, Math.max.apply(null, tasks.map(function (t) { return Math.max(t.ef, t.lf == null ? t.ef : t.lf); })));
      // Whole calendar days around it.
      var loDay = new Date(startMs + (lo / hpd) * DAY_MS); loDay.setHours(0, 0, 0, 0);
      var hiDay = new Date(startMs + (hi / hpd) * DAY_MS); hiDay.setHours(0, 0, 0, 0); hiDay = new Date(hiDay.getTime() + DAY_MS);
      var h0 = ((loDay.getTime() - startMs) / DAY_MS) * hpd;
      var h1 = ((hiDay.getTime() - startMs) / DAY_MS) * hpd;
      var days = Math.max(1, Math.round((h1 - h0) / hpd));
      if (!state.pxDay) {
        var avail = Math.max(400, ((stage.getBoundingClientRect().width || 1000) - LABEL_W - 20));
        state.pxDay = Math.max(28, Math.min(480, avail / days));
      }
      var pxH = state.pxDay / hpd;
      var X = function (h) { return Math.round((h - h0) * pxH * 10) / 10; };
      var W = Math.ceil(days * state.pxDay) + 40;
      var H = AXIS_H + tasks.length * ROW_H + 36; // room under the rows for the line labels
      var svg = sv('svg', { width: W, height: H, role: 'img', 'aria-label': 'Timeline of the tasks, critical path in red' });
      chart.appendChild(svg);
      var bands = sv('g', {});
      svg.appendChild(bands);
      var ax = sv('g', { class: 'gax' });
      svg.appendChild(ax);
      for (var i = 0; i < days; i++) {
        var day = new Date(loDay.getTime() + i * DAY_MS + DAY_MS / 2);
        var x = X(h0 + i * hpd);
        if (i % 2 === 1) bands.appendChild(sv('rect', { class: 'gday', x: x, y: AXIS_H, width: state.pxDay, height: H - AXIS_H }));
        svg.appendChild(sv('line', { class: 'gx', x1: x, y1: AXIS_H - 6, x2: x, y2: H }));
        var showMonth = i === 0 || day.getDate() === 1;
        if (state.pxDay >= 26 || day.getDay() === 1 || showMonth) {
          ax.appendChild(sv('text', { x: x + 4, y: AXIS_H - 9 }, (state.pxDay >= 60 ? DOW[day.getDay()] + ' ' : '') + day.getDate()));
        }
        if (showMonth) ax.appendChild(sv('text', { class: 'mo', x: x + 4, y: 13 }, MON[day.getMonth()] + ' ' + day.getFullYear()));
      }
      svg.appendChild(sv('line', { class: 'gx', x1: 0, y1: AXIS_H, x2: W, y2: AXIS_H }));
      var rowY = {};
      tasks.forEach(function (t, i) { rowY[t.card] = AXIS_H + i * ROW_H; });
      // links as thin elbows, behind the bars
      var dg = sv('g', {});
      svg.appendChild(dg);
      (c.edges || []).forEach(function (e) {
        if (rowY[e.from] == null || rowY[e.to] == null) return;
        var a = byCard[e.from], b = byCard[e.to];
        var x1 = X(a.ef), y1 = rowY[e.from] + ROW_H / 2, x2 = X(b.es), y2 = rowY[e.to] + ROW_H / 2;
        var mx = Math.max(x1 + 6, x2 - 6);
        var cls = 'gdep' + (e.critical ? ' crit' : '') + (!ownerOn(a) && !ownerOn(b) ? ' dim' : '');
        dg.appendChild(sv('path', { class: cls, d: 'M' + x1 + ',' + y1 + ' H' + mx + ' V' + y2 + ' H' + x2 }));
      });
      tasks.forEach(function (t) {
        var y = rowY[t.card];
        var on = ownerOn(t);
        var g = sv('g', { class: 'grow' + (state.sel === t.card ? ' sel' : '') + (on ? '' : ' dim'), 'data-card': t.card });
        g.appendChild(sv('rect', { class: 'hit', x: 0, y: y, width: W, height: ROW_H }));
        var bx = X(t.es), bw = Math.max(2, X(t.ef) - X(t.es));
        var cls = 'bar' + (t.done ? ' done' : t.critical ? ' crit' : '') + (t.estimateMissing ? ' miss' : '');
        if (t.duration === 0) {
          var cx = X(t.es), cy = y + ROW_H / 2;
          g.appendChild(sv('path', { class: cls, d: 'M' + cx + ',' + (cy - 6) + ' L' + (cx + 6) + ',' + cy + ' L' + cx + ',' + (cy + 6) + ' L' + (cx - 6) + ',' + cy + ' z' }));
        } else g.appendChild(sv('rect', { class: cls, x: bx, y: y + 6, width: bw, height: ROW_H - 12, rx: 3 }));
        var tail = bx + bw;
        if (!t.done && t.tf > 0) {
          var sw = X(t.lf) - X(t.ef);
          g.appendChild(sv('rect', { class: 'slack', x: X(t.ef), y: y + 8, width: Math.max(1, sw), height: ROW_H - 16, rx: 2 }));
          tail = Math.max(tail, X(t.lf));
        } else if (!t.done && t.tf < 0) {
          g.appendChild(sv('line', { class: 'late', x1: X(t.lf), y1: y + 4, x2: X(t.ef), y2: y + 4 }));
        }
        var lbl = fmtH(t.duration, hpd) + (t.estimateMissing ? '?' : '') + (t.done ? ' · done' : ' · slack ' + fmtH(t.tf, hpd));
        g.appendChild(sv('text', { class: 'gl', x: tail + 5, y: y + ROW_H / 2 + 4 }, lbl));
        g.appendChild(sv('title', {}, '#' + t.card + ' ' + t.title + '\n' + fmtAt(t.esAt) + ' → ' + fmtAt(t.efAt) + (t.done ? ' (done)' : '\nlatest finish ' + fmtAt(t.lfAt) + ', slack ' + fmtH(t.tf, hpd)) + (t.critical ? '\ncritical' : '')));
        g.addEventListener('click', function () { pick(t.card === state.sel ? null : t.card); });
        svg.appendChild(g);

        var row = el('div', 'row' + (t.critical ? ' crit' : '') + (t.done ? ' done' : '') + (state.sel === t.card ? ' sel' : '') + (on ? '' : ' dim'));
        row.appendChild(el('span', 't', '#' + t.card + ' ' + t.title));
        if (t.owner) row.appendChild(el('span', 'o', t.owner));
        row.title = '#' + t.card + ' ' + t.title + (t.owner ? ' (' + t.owner + ')' : '');
        row.addEventListener('click', function () { pick(t.card === state.sel ? null : t.card); });
        labels.appendChild(row);
      });
      // Labelled under the rows, each on its own line so two at the same time do not overlap.
      function vline(h, cls, text, dy) {
        var x = X(h);
        svg.appendChild(sv('line', { class: 'vl ' + cls, x1: x, y1: AXIS_H - 4, x2: x, y2: H - 2 }));
        svg.appendChild(sv('text', { class: 'vt ' + cls, x: x + 4, y: H - dy }, text));
      }
      vline(c.nowH, 'now', 'Now', 24);
      if (c.tasks.some(function (t) { return !t.done; })) vline(c.finishH, 'fin', 'Finish ' + fmtAt(c.finish), 13);
      if (c.deadlineH != null) vline(c.deadlineH, 'dl', 'Deadline ' + fmtAt(c.deadline), 2);

      var k1 = el('span');
      k1.appendChild(el('i'));
      k1.appendChild(document.createTextNode('critical'));
      key.appendChild(k1);
      var k2 = el('span');
      k2.appendChild(el('i', 'sl'));
      k2.appendChild(document.createTextNode('slack to the latest finish'));
      key.appendChild(k2);
      var k3 = el('span');
      k3.appendChild(el('i', 'dl'));
      k3.appendChild(document.createTextNode('deadline'));
      key.appendChild(k3);
      var k4 = el('span');
      k4.appendChild(el('i', 'nw'));
      k4.appendChild(document.createTextNode('now'));
      key.appendChild(k4);
      key.appendChild(el('span', null, 'A day is ' + hpd + ' working hours · dashed bar: estimate missing · −/+ change the scale'));
      // The first time, scroll so "now" is in view; after a refresh, keep where the reader was.
      if (state.scroll == null) {
        var seen = Math.max(200, (stage.getBoundingClientRect().width || 1000) - LABEL_W);
        state.scroll = { left: X(c.nowH) > seen * 0.6 ? Math.max(0, X(c.nowH) - 80) : 0, top: 0 };
      }
      var sc = state.scroll;
      requestAnimationFrame(function () { host.scrollLeft = sc.left; host.scrollTop = sc.top; });
      host.addEventListener('scroll', function () { state.scroll = { left: host.scrollLeft, top: host.scrollTop }; });
    }

    function redraw() {
      clear(stage);
      clear(key);
      Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b5) { b5.classList.toggle('on', b5.getAttribute('data-view') === state.view); });
      if (state.view === 'timeline') drawTimeline();
      else drawNetwork();
      showDetail();
    }

    /** Select a task (null: none); `reveal` switches nothing but centres the network on it. */
    function pick(card, reveal) {
      state.sel = card;
      redraw();
      if (reveal && card != null && view && state.view !== 'timeline') {
        var g = null;
        Array.prototype.forEach.call(view.vp.querySelectorAll('g'), function (n) { if (String(n.getAttribute('data-card')) === String(card)) g = n; });
        if (g) {
          var m = /translate\(([-\d.]+),([-\d.]+)\)/.exec(g.getAttribute('transform') || '');
          if (m) {
            var s = stageSize();
            state.tx = s.w / 2 - (Number(m[1]) + NODE_W / 2) * state.k;
            state.ty = s.h / 2 - (Number(m[2]) + NODE_H / 2) * state.k;
            applyTransform();
          }
        }
      }
    }

    redraw();
    return box;
  }

  window.PlanCpm = { render: render, layout: layout, fmtH: fmtH, wrapText: wrapText, lagText: lagText };
})();
