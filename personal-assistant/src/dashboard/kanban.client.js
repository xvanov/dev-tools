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
//   JarvisKanban.ask(lane, card)  the question a move into a Blocked column asks, as a dialog:
//                                 waiting → who or what (required) and an optional follow-up date;
//                                 on_me → what is needed (optional). Resolves to the move's body, or null.
//   JarvisKanban.moveMenu(card, onPick)  the non-drag way: a Move button and its menu of columns
//                                 (and "Let Jarvis place it" for a card placed by hand). Phones and keyboards.
//
// Every value from the server goes in as text (textContent), never as markup.

(function () {
  const COLUMNS = [
    { key: 'inbox', title: 'Backlog', hint: 'Captured, not ready yet, or for later. New cards land here unless the system knows more.' },
    { key: 'next', title: 'Next', hint: 'Ready to work on: due within two days, a session prepared to start, just unblocked, or put here by you.' },
    { key: 'doing', title: 'In progress', hint: 'A Build run or a Run session works on it, or you said you are.' },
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
      ...(c.blockers || []).map((b) => b.who)].filter(Boolean).join(' '));
    return words.every((w) => hay.includes(w));
  }

  /** Pure. Cards per column, in order. Waiting: past the follow-up date first, then longest waiting. */
  function group(cards, closed = [], filter = {}) {
    const by = Object.fromEntries(COLUMNS.map((c) => [c.key, []]));
    for (const c of cards || []) {
      if (!matches(c, filter)) continue;
      (by[c.lane] || by.inbox).push(c);
    }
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
  function ask(lane, card) {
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

  const api = { COLUMNS, TITLE, matches, group, draggable, dropZone, ask, moveMenu, isOpen: () => Boolean(openMenu) || (typeof document !== 'undefined' && Boolean(document.querySelector('dialog.kb-dialog[open]'))) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.JarvisKanban = api;
})();
