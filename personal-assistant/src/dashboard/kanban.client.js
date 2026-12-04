'use strict';

// Plan's kanban board (index.html renders the cards; this file is the board's own parts):
//
//   JarvisKanban.COLUMNS          the six columns, in order: key, title, hint
//   JarvisKanban.group(cards, closed, filter)
//                                 the board's cards (GET api/state board.onMe, each with `lane` from
//                                 src/commitments/lanes.ts) and the closed ones (Done) per column,
//                                 filtered by words and project. Pure: test/kanban.test.js.
//   JarvisKanban.matches(card, filter)
//   JarvisKanban.draggable(cardEl, handleEl, id)  drag a card by its title row (desktop)
//   JarvisKanban.dropZone(colEl, key, onDrop)       a column that takes a dropped card
//   JarvisKanban.ask(lane, card, cards)  the question a move into a Blocked column asks, as a dialog:
//                                 blocked → which card(s) it waits on (required: pick from `cards`, the
//                                 board's, or type ids); waiting → who or what (required) and an optional
//                                 follow-up date; on_me → what is needed (optional). Resolves to the move's
//                                 body, or null.
//   JarvisKanban.blockerIds(text, picked)  pure: the ids typed ("12, #15") and picked, once each.
//   JarvisKanban.moveMenu(card, onPick)  the non-drag way: a Move button and its menu of columns
//                                 (and "Let Jarvis place it" for a card placed by hand). Phones and keyboards.
//                                 Its last item, "Estimate and after…", picks `schedule`.
//   JarvisKanban.askSchedule(card, cards, info)  the critical path's fields of a card, as a dialog: its
//                                 estimate (4, 4h, 90m, 1.5d) and the cards it comes after (12, 15:2h; a
//                                 negative lag is a lead). `info.page`: the page task's values (the
//                                 fallback, shown as a hint). Resolves to {estimate, after} (null clears one), or null.
//   JarvisKanban.VIEWS / viewFrom(search, saved)  Plan's two views, kanban and cpm; which one to open (pure).
//
// Every value from the server goes in as text (textContent), never as markup.

(function () {
  const COLUMNS = [
    { key: 'inbox', title: 'Backlog', hint: 'Not started. The ones ready to work on (due within two days, a session prepared to start, just unblocked) are at the top.' },
    { key: 'doing', title: 'In progress', hint: 'A Build run or a Run session works on it, or you said you are.' },
    { key: 'blocked', title: 'Blocked', hint: 'Waits on other cards: another task (waiting on you, on others, or an agent\'s work) has to be done first. It goes back to Backlog by itself when they are all closed.' },
    { key: 'on_me', title: 'Blocked — on me', hint: 'Needs you: a Build run asks or waits, a question, "looks done — confirm?", a step only you can do, a finished run to review.' },
    { key: 'waiting', title: 'Blocked — waiting on others', hint: 'Waiting on another person or organisation: who, since when, and when to follow up.' },
    { key: 'done', title: 'Done', hint: 'Closed in the last three days. Drop a card here to close it; move it out to reopen it.' },
  ];
  const TITLE = Object.fromEntries(COLUMNS.map((c) => [c.key, c.title]));

  const norm = (s) => String(s || '').toLowerCase();

  /** Pure. Does a card match the filter: every word in its title, id, who, project or waiting-on; and the project. */
  function matches(c, filter = {}) {
    const project = c.standalone ? c.asks?.[0]?.project : c.project;
    if (filter.project === '-' && project) return false;
    if (filter.project && filter.project !== '-' && project !== filter.project) return false;
    const words = norm(filter.q).split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    const hay = norm([c.summary, c.standalone ? c.asks?.[0]?.title : null, `#${c.id}`, c.who, project, c.placement?.waiting_on, c.lane_why,
      ...(c.blockers || []).map((b) => b.who), ...(c.waits_on || []).map((w) => w.summary)].filter(Boolean).join(' '));
    return words.every((w) => hay.includes(w));
  }

  const dueAt = (c) => { const n = Date.parse(c.due_at || ''); return Number.isFinite(n) ? n : Infinity; };

  /**
   * Pure. Cards per column, in order. Backlog: the ready ones first (soonest due first), the rest in the
   * board's order. Waiting: past the follow-up date first, then longest waiting. A card from the old Next
   * column is in Backlog.
   */
  function group(cards, closed = [], filter = {}) {
    const by = Object.fromEntries(COLUMNS.map((c) => [c.key, []]));
    for (const c of cards || []) {
      if (!matches(c, filter)) continue;
      (by[c.lane] || by.inbox).push(c);
    }
    by.inbox = by.inbox.map((c, i) => ({ c, i }))
      .sort((a, b) => Number(Boolean(b.c.lane_ready)) - Number(Boolean(a.c.lane_ready)) || (a.c.lane_ready && b.c.lane_ready ? dueAt(a.c) - dueAt(b.c) : 0) || a.i - b.i)
      .map((x) => x.c);
    by.waiting.sort((a, b) => Number(Boolean(b.wait?.follow_up_due)) - Number(Boolean(a.wait?.follow_up_due)) || (b.wait?.days ?? -1) - (a.wait?.days ?? -1));
    by.done = (closed || []).filter((c) => matches(c, filter)).map((c) => ({ ...c, lane: 'done', closed: true }));
    return COLUMNS.map((col) => ({ ...col, cards: by[col.key] }));
  }

  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (v != null && v !== false) n.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids) if (k != null) n.append(k);
    return n;
  }

  // ---- drag and drop (desktop) -------------------------------------------------------------
  const MIME = 'application/x-jarvis-card';
  let dragging = null;

  function draggable(cardEl, handleEl, id) {
    handleEl.setAttribute('draggable', 'true');
    handleEl.classList.add('kb-handle');
    handleEl.addEventListener('dragstart', (e) => {
      dragging = String(id);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(MIME, String(id));
      e.dataTransfer.setData('text/plain', `#${id}`);
      try { e.dataTransfer.setDragImage(cardEl, 16, 16); } catch { /* older browsers: the handle */ }
      cardEl.classList.add('kb-dragging');
      document.body.classList.add('kb-drag');
    });
    handleEl.addEventListener('dragend', () => {
      dragging = null;
      cardEl.classList.remove('kb-dragging');
      document.body.classList.remove('kb-drag');
      document.querySelectorAll('.kb-col.drop').forEach((x) => x.classList.remove('drop'));
    });
  }

  function dropZone(colEl, key, onDrop) {
    const ok = (e) => dragging != null || [...(e.dataTransfer?.types || [])].includes(MIME);
    colEl.addEventListener('dragover', (e) => {
      if (!ok(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      colEl.classList.add('drop');
    });
    colEl.addEventListener('dragleave', (e) => {
      if (!colEl.contains(e.relatedTarget)) colEl.classList.remove('drop');
    });
    colEl.addEventListener('drop', (e) => {
      if (!ok(e)) return;
      e.preventDefault();
      colEl.classList.remove('drop');
      const id = e.dataTransfer.getData(MIME) || dragging;
      if (id) onDrop(String(id), key);
    });
  }

  // ---- what a move into a Blocked column asks ----------------------------------------------
  /** Pure. Card ids typed ("12, #15 18") and picked (["12"]), positive integers, once each, in order. */
  function blockerIds(text, picked = []) {
    const out = [];
    for (const p of [...String(text || '').split(/[\s,;]+/), ...picked]) {
      const n = Number(String(p || '').trim().replace(/^#/, ''));
      if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    }
    return out;
  }

  function askBlocked(card, cards) {
    return new Promise((resolve) => {
      const was = String(card.placement?.blocked_by || '');
      const ids = el('input', { type: 'text', maxlength: '200', placeholder: '12, 15', autocomplete: 'off', inputmode: 'numeric' });
      const others = (cards || []).filter((c) => !c.standalone && !c.closed && String(c.id) !== String(card.id));
      const pick = el('select', { multiple: true, size: String(Math.min(8, Math.max(3, others.length))), 'aria-label': 'Cards it waits on' },
        ...others.map((c) => {
          const o = el('option', { value: String(c.id) }, `#${c.id} ${String(c.summary || '').slice(0, 90)}${c.lane && c.lane !== 'inbox' ? ` (${TITLE[c.lane] || c.lane})` : ''}`);
          if (blockerIds(was).includes(Number(c.id))) o.selected = true;
          return o;
        }));
      // Typed ids: the ones not in the list (a card off the board).
      ids.value = blockerIds(was).filter((n) => !others.some((c) => String(c.id) === String(n))).join(', ');
      const reason = el('input', { type: 'text', maxlength: '200', placeholder: 'why (optional)', autocomplete: 'off' });
      const err = el('div', { class: 'kb-err', role: 'alert', hidden: true });
      const go = el('button', { type: 'submit', class: 'primary' }, 'Move');
      const cancel = el('button', { type: 'button' }, 'Cancel');
      const field = (label, input, hint) => el('label', { class: 'kb-field' }, el('span', {}, label), input, hint ? el('span', { class: 'kb-hint' }, hint) : null);
      const form = el('form', { method: 'dialog', class: 'kb-ask' },
        el('h3', {}, `Move to ${TITLE.blocked}`),
        el('div', { class: 'kb-hint' }, `#${card.id} · ${card.summary || ''}`),
        others.length ? field('Waits on (pick one or more)', pick, 'Ctrl or Cmd to pick several.') : null,
        field(others.length ? 'Or card ids' : 'Waits on card ids', ids, 'When every one of them is done or dismissed, this card goes back to Backlog by itself.'),
        field('Why (optional)', reason),
        err,
        el('div', { class: 'actions' }, go, cancel));
      const dlg = el('dialog', { class: 'kb-dialog', 'aria-label': `Move to ${TITLE.blocked}` }, form);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        dlg.close();
        dlg.remove();
        resolve(v);
      };
      cancel.addEventListener('click', () => finish(null));
      dlg.addEventListener('cancel', () => finish(null));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const by = blockerIds(ids.value, [...pick.selectedOptions].map((o) => o.value));
        const self = by.includes(Number(card.id));
        if (!by.length || self) {
          err.textContent = self ? 'A card cannot wait on itself.' : 'Which card does it wait on? Pick one or type its id.';
          err.hidden = false;
          (others.length ? pick : ids).focus();
          return;
        }
        finish({ lane: 'blocked', by, reason: reason.value.trim() || null });
      });
      document.body.append(dlg);
      dlg.showModal();
      (others.length ? pick : ids).focus();
    });
  }

  function ask(lane, card, cards = []) {
    if (lane === 'blocked') return askBlocked(card, cards);
    if (lane !== 'waiting' && lane !== 'on_me') return Promise.resolve({ lane });
    return new Promise((resolve) => {
      const p = card.placement || {};
      const waiting = lane === 'waiting';
      const field = (label, input, hint) => el('label', { class: 'kb-field' }, el('span', {}, label), input, hint ? el('span', { class: 'kb-hint' }, hint) : null);
      const who = el('input', { type: 'text', maxlength: '200', required: waiting, placeholder: 'a person, team or company', autocomplete: 'off' });
      who.value = p.waiting_on || (card.blockers || []).map((b) => b.who).filter(Boolean).join(', ') || (card.direction === 'owed_to_me' ? card.who || '' : '');
      const follow = el('input', { type: 'text', maxlength: '80', placeholder: 'friday, 3d, 2026-12-10', autocomplete: 'off' });
      if (p.follow_up_at) follow.value = String(p.follow_up_at).slice(0, 10);
      const pick = el('input', { type: 'date', 'aria-label': 'Pick the follow-up date' });
      pick.addEventListener('change', () => { if (pick.value) follow.value = pick.value; });
      const need = el('input', { type: 'text', maxlength: '500', placeholder: 'a decision, a review, a login…', autocomplete: 'off' });
      need.value = p.need || '';
      const err = el('div', { class: 'kb-err', role: 'alert', hidden: true });
      const go = el('button', { type: 'submit', class: 'primary' }, 'Move');
      const cancel = el('button', { type: 'button' }, 'Cancel');
      const form = el('form', { method: 'dialog', class: 'kb-ask' },
        el('h3', {}, `Move to ${TITLE[lane]}`),
        el('div', { class: 'kb-hint' }, `#${card.id} · ${card.summary || ''}`),
        waiting ? field('Waiting on', who, 'Another person or organisation, not you.') : null,
        waiting ? field('Follow up (optional)', el('div', { class: 'kb-row' }, follow, pick)) : null,
        waiting ? null : field('What is needed from you (optional)', need),
        err,
        el('div', { class: 'actions' }, go, cancel));
      const dlg = el('dialog', { class: 'kb-dialog', 'aria-label': `Move to ${TITLE[lane]}` }, form);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        dlg.close();
        dlg.remove();
        resolve(v);
      };
      cancel.addEventListener('click', () => finish(null));
      dlg.addEventListener('cancel', () => finish(null));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (waiting && !who.value.trim()) {
          err.textContent = 'Who or what is it waiting on?';
          err.hidden = false;
          who.focus();
          return;
        }
        finish(waiting ? { lane, waiting_on: who.value.trim(), follow_up: follow.value.trim() || null } : { lane, need: need.value.trim() || null });
      });
      document.body.append(dlg);
      dlg.showModal();
      (waiting ? who : need).focus();
    });
  }

  // ---- the critical path's fields: estimate and after --------------------------------------
  /** Pure. Which Plan view to open: ?view=cpm|kanban in the address wins, then the remembered one, else kanban. */
  const VIEWS = ['kanban', 'cpm'];
  function viewFrom(search, saved) {
    let v = null;
    try { v = new URLSearchParams(search || '').get('view'); } catch { v = null; }
    if (v === 'critical' || v === 'critical-path') v = 'cpm';
    if (VIEWS.includes(v)) return v;
    return VIEWS.includes(saved) ? saved : 'kanban';
  }

  function askSchedule(card, cards = [], info = {}) {
    return new Promise((resolve) => {
      const field = (label, input, hint) => el('label', { class: 'kb-field' }, el('span', {}, label), input, hint ? el('span', { class: 'kb-hint' }, hint) : null);
      const est = el('input', { type: 'text', maxlength: '20', placeholder: info.page?.estimate != null ? `${info.page.estimate} (from page ${info.page.slug})` : '4h', autocomplete: 'off' });
      est.value = card.estimate == null ? '' : String(card.estimate);
      const after = el('input', { type: 'text', maxlength: '400', placeholder: info.page?.after ? `${info.page.after} (from page ${info.page.slug})` : '12, 15:2h', autocomplete: 'off' });
      after.value = card.after == null ? '' : String(card.after);
      const others = (cards || []).filter((c) => !c.standalone && !c.closed && String(c.id) !== String(card.id));
      const pick = el('select', { 'aria-label': 'Add a card it comes after' }, el('option', { value: '' }, 'Add a card…'),
        ...others.map((c) => el('option', { value: String(c.id) }, `#${c.id} ${String(c.summary || '').slice(0, 90)}`)));
      pick.addEventListener('change', () => {
        if (!pick.value) return;
        const have = blockerIds(after.value.replace(/:[^,\s;]*/g, ''));
        if (!have.includes(Number(pick.value))) after.value = after.value.trim() ? `${after.value.trim().replace(/,\s*$/, '')}, ${pick.value}` : pick.value;
        pick.value = '';
      });
      const blocked = (info.blockedBy || []).length ? `Its Blocked lane adds ${info.blockedBy.map((n) => `#${n}`).join(', ')} either way.` : '';
      const err = el('div', { class: 'kb-err', role: 'alert', hidden: true });
      const go = el('button', { type: 'submit', class: 'primary' }, 'Save');
      const cancel = el('button', { type: 'button' }, 'Cancel');
      const form = el('form', { method: 'dialog', class: 'kb-ask' },
        el('h3', {}, 'Estimate and after'),
        el('div', { class: 'kb-hint' }, `#${card.id} · ${card.summary || card.title || ''}`),
        field('Estimate (working hours)', est, `4, 4h, 90m or 1.5d (a day is the view's hours per day). Empty: ${info.page?.estimate != null ? `the page's ${info.page.estimate}` : '4h, marked as missing'}.`),
        field('Comes after (card ids)', after, `Finish-to-start. 15:2h waits 2h after #15; 15:-2h starts 2h before it ends (a lead). Empty: ${info.page?.after ? `the page's ${info.page.after}` : 'none'}. ${blocked}`),
        others.length ? pick : null,
        err,
        el('div', { class: 'actions' }, go, cancel));
      const dlg = el('dialog', { class: 'kb-dialog', 'aria-label': 'Estimate and after' }, form);
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        dlg.close();
        dlg.remove();
        resolve(v);
      };
      cancel.addEventListener('click', () => finish(null));
      dlg.addEventListener('cancel', () => finish(null));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const e1 = est.value.trim();
        if (e1 && !/^\d+(\.\d+)?\s*(h|hr|hrs|hours?|m|min|mins|minutes?|d|days?)?$/i.test(e1)) {
          err.textContent = 'The estimate is working hours: 4, 4h, 90m or 1.5d.';
          err.hidden = false;
          est.focus();
          return;
        }
        if (blockerIds(after.value.replace(/:[^,\s;]*/g, '')).includes(Number(card.id))) {
          err.textContent = 'A card cannot come after itself.';
          err.hidden = false;
          after.focus();
          return;
        }
        finish({ estimate: e1 || null, after: after.value.trim() || null });
      });
      document.body.append(dlg);
      dlg.showModal();
      est.focus();
    });
  }

  // ---- the non-drag way: Move ▾ ------------------------------------------------------------
  let openMenu = null;
  function closeMenu() {
    if (!openMenu) return;
    openMenu.menu.remove();
    openMenu.button.setAttribute('aria-expanded', 'false');
    openMenu = null;
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('click', (e) => { if (openMenu && !openMenu.wrap.contains(e.target) && !openMenu.menu.contains(e.target)) closeMenu(); });
    // A fixed menu would float away from its card: scrolling closes it.
    window.addEventListener('scroll', (e) => { if (openMenu && !openMenu.menu.contains(e.target)) closeMenu(); }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && openMenu) { const b = openMenu.button; closeMenu(); b.focus(); }
    });
  }

  function moveMenu(card, onPick) {
    const button = el('button', { type: 'button', class: 'kb-move', 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: 'Move this card to another column' }, 'Move');
    const wrap = el('span', { class: 'dmenu-wrap' }, button);
    button.addEventListener('click', () => {
      if (openMenu?.button === button) return closeMenu();
      closeMenu();
      const items = COLUMNS.filter((c) => c.key !== card.lane).map((c) => ({ key: c.key, label: c.title }));
      if (card.lane_by === 'you' && !card.closed) items.push({ key: 'auto', label: 'Let Jarvis place it' });
      if (!card.closed && !card.standalone) items.push({ key: 'schedule', label: 'Estimate and after…' });
      const menu = el('div', { class: 'kb-menu', role: 'menu' }, ...items.map((it) => {
        const b = el('button', { type: 'button', role: 'menuitem' }, it.label);
        b.addEventListener('click', () => { closeMenu(); onPick(it.key); });
        return b;
      }));
      // Pinned to the viewport: the board scrolls sideways and would clip a menu inside it.
      document.body.append(menu);
      const r = button.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(r.left, document.documentElement.clientWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${r.bottom + 4 + menu.offsetHeight > window.innerHeight - 8 ? Math.max(8, r.top - menu.offsetHeight - 4) : r.bottom + 4}px`;
      button.setAttribute('aria-expanded', 'true');
      openMenu = { button, menu, wrap };
      menu.querySelector('button')?.focus();
    });
    return wrap;
  }

  const api = { COLUMNS, TITLE, VIEWS, matches, group, blockerIds, viewFrom, draggable, dropZone, ask, askSchedule, moveMenu, isOpen: () => Boolean(openMenu) || (typeof document !== 'undefined' && Boolean(document.querySelector('dialog.kb-dialog[open]'))) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.JarvisKanban = api;
})();
