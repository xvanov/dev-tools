'use strict';

// The Build board's Evals & Loop table at phone width (src/dashboard/build.harness.client.js summarySection,
// factory.html): every figure cell carries its column's name as data-label, which the stylesheet shows beside the
// value when the rows stack below 640px, so the table never scrolls sideways.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

// A tiny element stand-in: enough for summarySection (el, append, setAttribute, addEventListener).
function el(tag, props) {
  const n = { tag, attrs: {}, kids: [], text: '', append(...k) { this.kids.push(...k); }, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {} };
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') n.attrs.class = v;
    else if (k === 'text') n.text = v;
    else if (v != null) n.attrs[k] = v;
  }
  for (const k of [].slice.call(arguments, 2)) if (k != null) n.kids.push(k);
  return n;
}
const all = (n, tag, out = []) => { if (n && typeof n === 'object') { if (n.tag === tag) out.push(n); (n.kids || []).forEach((k) => all(k, tag, out)); } return out; };

global.document = {}; // the browser half is built only when a document exists; c.el makes the elements
const H = require('../src/dashboard/build.harness.client.js');

const prof = (profile, o) => ({ profile, loops: 2, open: 0, gated: 2, first_try: 1, after_retry: 1, retries: 1, handed_back: 0, skipped: 0, unverified: 0, replay: null, cost_usd: 1.5, ...o });
const c = { el, open: { 'evals:summary': true }, draw() {} };
// Seed the cache the way loadSummary would: fetch answers once, then the section is drawn from it.
global.fetch = () => Promise.resolve({ json: () => ({ days: 30, profiles: [prof('feature'), prof('fix', { handed_back: 1 })], total: prof('all', { loops: 4 }) }) });
H.summarySection(c);

setTimeout(() => {
  const sec = H.summarySection(c);
  const heads = all(sec, 'th').map((t) => t.text);
  const rows = all(sec, 'tr').filter((r) => all(r, 'td').length);
  assert.strictEqual(rows.length, 3, 'two recipes and the total');
  for (const r of rows) {
    const tds = all(r, 'td');
    assert.strictEqual(tds.length, heads.length);
    assert.strictEqual(tds[0].attrs.class, 'recipe', 'the recipe cell is the stacked block\'s title');
    assert.ok(!tds[0].attrs['data-label']);
    assert.deepStrictEqual(tds.slice(1).map((t) => t.attrs['data-label']), heads.slice(1), 'each figure is labelled with its column');
  }
  assert.ok(/\bfirst\b/.test(all(rows[0], 'td')[2].attrs.class), 'the first-try cell is named, not found by position');

  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'factory.html'), 'utf8');
  const media = /@media \(max-width: 640px\) \{([\s\S]*?)\n  \}/.exec(css);
  assert.ok(media, 'a phone-width rule for the table');
  assert.ok(/table\.evaltable tr \{ display: grid/.test(media[1]), 'rows stack as grids');
  assert.ok(/td::before \{ content: attr\(data-label\)/.test(media[1]), 'labels come from data-label');
  assert.ok(/\.tablewrap \{ overflow-x: visible/.test(media[1]), 'no sideways scroll');
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(media[1]), 'theme colours only (theme.css variables)');
  console.log('buildEvalsPhoneTable ok');
}, 20);
