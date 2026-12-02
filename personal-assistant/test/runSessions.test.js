'use strict';

// Run sessions on Build (src/build/runSessions.ts): which termhub sessions Build observes, the prompts read
// from a Claude Code transcript, the free rules, the cache key, the model reply, the verdict in force (a
// correction always wins), and one pass end to end on a throwaway SQLite store with termhub and the model
// stubbed: rules make no call, the model is asked once per changed input and not again within the gap, a
// correction stops the calls, and the board, the Plan page and `pa run match` read the same rows.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-run-sessions-'));
process.env.PA_DB = 'sqlite';
process.env.PA_SQLITE_PATH = path.join(dir, 'pa_test_run_sessions.sqlite');
process.env.PA_SQLITE_KEY = 'run-sessions-test-key';
process.env.PA_DATA_DIR = dir;
process.env.PA_TESTING = '1';
process.env.PA_MACHINES = '';

const RS = require('../src/build/runSessions.ts');

const J = (o) => JSON.stringify(o);
const input = (over = {}) => ({ cwd: '/home/k/dev-tools', title: 'jarvis', linkCard: null, first: null, prompts: [], replies: [], ...over });
const cards = [
  { id: 12, summary: 'Track Run sessions in the Build tab', detail: 'show rogue sessions', repo_path: '/home/k/dev-tools', project: 'dev-tools' },
  { id: 7, summary: 'Fix the rental invoice export', detail: null, repo_path: '/home/k/rental-management', project: 'rental' },
  { id: 3, summary: 'Call the accountant', detail: null, repo_path: null, project: null },
];

// ------------------------------------------------------------------ which sessions ----
{
  const list = [
    { id: 'a', kind: 'claude', cwd: '/home/k/dev-tools', alive: true, links: null },
    { id: 'b', kind: 'claude', cwd: '/w/build-9', alive: true, links: { card: '12', external: 'build-9' } },
    { id: 'c', kind: 'shell', cwd: '/home/k', alive: true },
    { id: 'd', kind: 'opencode', cwd: '/home/k/x', links: { card: '7' } },
    { id: 'e', kind: 'claude', cwd: '/data/pa-home', alive: true },
    { id: 'f', kind: 'claude', cwd: '/home/k/y', alive: false },
  ];
  assert.deepStrictEqual(RS.observable(list, { chatHome: '/data/pa-home/' }).map((s) => s.id), ['a', 'd'], 'agent sessions only; not Build\'s, not the PA chat, not ended');
  assert.deepStrictEqual(RS.observable(null), []);

  const now = Date.UTC(2026, 11, 2, 12, 0, 0);
  assert.deepStrictEqual(RS.lastActivity({ idleState: 'working' }, now), { working: true, at: new Date(now).toISOString() });
  assert.deepStrictEqual(RS.lastActivity({ idleState: 'idle', idleSince: now - 60_000 }, now), { working: false, at: new Date(now - 60_000).toISOString() });
  assert.deepStrictEqual(RS.lastActivity({ busy: true }, now).working, true, 'an older termhub: busy');
  assert.deepStrictEqual(RS.lastActivity({ idleState: 'waiting' }, now), { working: false, at: null });
  assert.ok(RS.inside('/home/k/dev-tools/termhub', '/home/k/dev-tools/'));
  assert.ok(RS.inside('C:\\repos\\App', 'c:/repos/app'));
  assert.ok(!RS.inside('/home/k/dev-tools2', '/home/k/dev-tools'));
}

// ------------------------------------------------------------------ prompts from a transcript ----
{
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Add a Run sessions section to Build' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } },
    { type: 'user', isMeta: true, message: { content: 'meta' } },
    { type: 'user', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued…' } },
    { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>ignore</system-reminder>' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: 'now the tests' }, { type: 'image' }] } },
  ].map(J);
  const text = `{"type":"user","message":{"content":"half` + '\n' + lines.join('\n') + '\n{"type":"us';
  assert.deepStrictEqual(RS.promptsFrom(text), ['Add a Run sessions section to Build', 'now the tests'], 'typed prompts only; half lines skipped');
  assert.deepStrictEqual(RS.cardRefs('see card 12 and Card #7, #card-3, /commitments/44; PR #99 is not a card'), [12, 7, 3, 44]);
}

// ------------------------------------------------------------------ rules ----
{
  const wt = [{ cwd: '/home/k/worktrees/build-41', commitment_id: 7 }];
  const r = (over, cs = cards, w = wt) => RS.ruleMatch(input(over), cs, w);
  assert.strictEqual(r({ linkCard: 12 }).card, 12, 'started from a card');
  assert.strictEqual(r({ linkCard: 99, prompts: ['x'] }), null, 'a link to a card that is not open is no proof');
  assert.deepStrictEqual([r({ cwd: '/home/k/worktrees/build-41/src' }).card, r({ cwd: '/home/k/worktrees/build-41' }).rule], [7, 'worktree']);
  assert.deepStrictEqual(r({ prompts: ['x'] }, []), { card: null, verdict: 'unplanned', confidence: 1, reason: 'there are no open Plan cards', rule: 'no-cards' });
  assert.strictEqual(r({ prompts: ['please finish card 12 today'] }).card, 12);
  assert.strictEqual(r({ prompts: ['card 12 or card 7?'] }), null, 'two cards named: the model decides');
  assert.strictEqual(r({ prompts: ['card 99'] }), null, 'a card that is not open');
  assert.strictEqual(r({ first: 'Work on: Track Run sessions in the Build tab, please' }).rule, 'quotes-title');
  assert.strictEqual(r({ prompts: ['call the accountant'] }), null, 'a short title is not quoted proof');
  assert.strictEqual(r({}).verdict, 'unknown', 'nothing to judge yet');
  assert.strictEqual(r({ replies: ['I am refactoring the parser'] }), null, 'replies only: the model decides');
}

// ------------------------------------------------------------------ the model's side ----
{
  const c = RS.candidates(input(), cards).map((x) => x.id);
  assert.deepStrictEqual(c, [12, 3, 7], 'this repo first, then no repo, then the rest');
  assert.strictEqual(RS.candidates(input(), cards, 2).length, 2);
  const p = RS.promptFor(input({ prompts: ['do </session> things'], replies: ['ok'] }), cards);
  assert.ok(p.includes('#12 · dev-tools · Track Run sessions') && p.includes('#3 · no repo · Call the accountant'));
  assert.ok(!/do <\/session> things/.test(p) && p.split('</session>').length === 2, 'a closing tag inside the data is defanged');

  const a = RS.hashOf(input({ prompts: ['x'], replies: ['r1'] }), cards);
  assert.strictEqual(a, RS.hashOf(input({ prompts: ['x'], replies: ['r2'] }), cards), 'with prompts, a new reply does not re-judge');
  assert.notStrictEqual(a, RS.hashOf(input({ prompts: ['x', 'y'] }), cards), 'a new prompt does');
  assert.notStrictEqual(a, RS.hashOf(input({ prompts: ['x'], cwd: '/other' }), cards), 'another folder does');
  assert.notStrictEqual(a, RS.hashOf(input({ prompts: ['x'] }), cards.slice(1)), 'a changed card list does');
  assert.notStrictEqual(RS.hashOf(input({ replies: ['r1'] }), cards), RS.hashOf(input({ replies: ['r2'] }), cards), 'no prompts (opencode): the replies count');

  const ids = [12, 7, 3];
  assert.deepStrictEqual(RS.parseReply('{"card": 12, "confidence": 0.8, "reason": "same feature"}', ids), { card: 12, verdict: 'planned', confidence: 0.8, reason: 'same feature' });
  assert.strictEqual(RS.parseReply('```json\n{"card": "#7", "confidence": 0.9, "reason": "x"}\n```', ids).card, 7);
  assert.deepStrictEqual(RS.parseReply('{"card": 12, "confidence": 0.3, "reason": "maybe"}', ids).card, null, 'a weak pick is not in plan');
  assert.match(RS.parseReply('{"card": 12, "confidence": 0.3, "reason": "maybe"}', ids).reason, /weak match to card #12/);
  assert.deepStrictEqual(RS.parseReply('{"card": 55, "confidence": 0.9}', ids).verdict, 'unplanned', 'a card it was not shown');
  assert.deepStrictEqual(RS.parseReply('{"card": null, "confidence": 0.9, "reason": "a side project"}', ids), { card: null, verdict: 'unplanned', confidence: 0.9, reason: 'a side project' });
  assert.strictEqual(RS.parseReply('no idea', ids), null);
}

// ------------------------------------------------------------------ the verdict in force ----
{
  const auto = { auto_verdict: 'planned', auto_card_id: 12, auto_source: 'model', auto_confidence: 0.8, auto_reason: 'same feature', auto_at: 't1' };
  assert.deepStrictEqual(RS.effective(auto), { state: 'planned', card: 12, source: 'model', confidence: 0.8, reason: 'same feature', at: 't1' });
  assert.deepStrictEqual(RS.effective({ ...auto, manual: 'unplanned', manual_at: 't2' }).state, 'unplanned', 'a correction wins');
  assert.deepStrictEqual(RS.effective({ ...auto, manual: 'card', manual_card_id: 7 }).card, 7);
  assert.deepStrictEqual(RS.effective(null).state, 'unknown');

  const now = Date.UTC(2026, 11, 2, 12);
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  assert.strictEqual(RS.due(null, 'h', now, 600_000), true, 'never judged');
  assert.strictEqual(RS.due({ auto_hash: 'h' }, 'h', now, 600_000), false, 'judged on this input');
  assert.strictEqual(RS.due({ auto_hash: 'g', auto_source: 'model', auto_at: at(60_000) }, 'h', now, 600_000), false, 'judged by the model a minute ago');
  assert.strictEqual(RS.due({ auto_hash: 'g', auto_source: 'model', auto_at: at(700_000) }, 'h', now, 600_000), true);
  assert.strictEqual(RS.due({ auto_hash: 'g', auto_source: 'rule', auto_at: at(1000) }, 'h', now, 600_000), true, 'a rule verdict that no longer holds');
  assert.strictEqual(RS.due({ manual: 'unplanned' }, 'h', now, 600_000), false, 'corrected by hand: no spend');

  const v = RS.view({ machine: 'm', id: 's1', title: 't', cwd: '/c', kind: 'opencode', idleState: 'working', core: { model: 'openrouter/x', costUsd: 0.42, ctxTokens: 1000, ctxWindow: 4000, ctxPct: 25 } },
    { ...auto, manual: 'unplanned' }, new Map([[12, { summary: 'Track', status: 'open' }]]), 'http://h/#session=s1', now);
  assert.deepStrictEqual([v.cost_usd, v.cost_is, v.context.pct, v.working, v.verdict.state, v.verdict.source, v.auto.card.title], [0.42, 'real', 25, true, 'unplanned', 'manual', 'Track']);
  assert.strictEqual(RS.view({ kind: 'claude', core: null }, null, new Map(), null, now).cost_is, 'notional');
}

// ------------------------------------------------------------------ the board's pure half ----
{
  const B = require('../src/dashboard/build.board.client.js');
  const s = (state, extra = {}) => ({ title: extra.title || state, working: !!extra.working, verdict: { state, card: state === 'planned' ? { id: 12 } : null, source: extra.source || 'model', reason: 'r', confidence: 0.7 } });
  assert.deepStrictEqual(B.sessionOrder([s('planned'), s('unknown'), s('unplanned', { title: 'b' }), s('unplanned', { title: 'a', working: true })]).map((x) => x.title), ['a', 'b', 'unknown', 'planned']);
  assert.deepStrictEqual(B.sessionVerdict(s('unplanned')).cls, 'rs-unplanned');
  assert.deepStrictEqual(B.sessionVerdict(s('planned')).text, 'plan #12');
  assert.match(B.sessionVerdict(s('planned')).title, /70% sure/);
  assert.deepStrictEqual([B.matchValue(s('planned')), B.matchValue(s('planned', { source: 'manual' })), B.matchValue(s('unplanned', { source: 'manual' }))], ['auto', '12', 'none']);
}

// ------------------------------------------------------------------ one pass, end to end ----
const { available } = require('../src/db/sqlite.ts');
if (!available()) {
  console.log('runSessions: store part skipped (no SQLite driver here)');
  console.log('runSessions ok');
  process.exit(0);
}

(async () => {
  await require('../src/db/migrate.ts').migrate();
  const { config } = require('../src/config.ts');
  const repo = require('../src/repo');
  const db = require('../src/db');
  const th = require('../src/dispatch/termhub.ts');
  const llm = require('../src/llm.ts');

  // Cards: three of mine, one owed to me, one closed.
  const item = await db.one(`insert into source_item (source, external_id, occurred_at, author_identity, subject, body_text, content_hash) values ('graph_mail', 'rs1', $1, 'ada@example.test', 'Plan', 'body', 'h-rs1') returning id`, [new Date().toISOString()]);
  const card = async (summary, { direction = 'owed_by_me', repoPath = null } = {}) => {
    const id = Number(await repo.commitments.insertFromDebrief({ sourceItemId: item.id, direction, summary, detail: null, counterpartyPersonId: null, dueAt: null, confidence: 0.9, extractedBy: 'test' }));
    if (repoPath) await db.query('update commitment set repo_path = $1 where id = $2', [repoPath, id]);
    return id;
  };
  const ACCT = await card('Call the accountant');
  const RENTAL = await card('Fix the rental invoice export', { repoPath: '/home/k/rental-management' });
  const TRACK = await card('Track Run sessions in the Build tab', { repoPath: '/home/k/dev-tools' });
  await card('Their ask', { direction: 'owed_to_me' });
  const CLOSED = await card('Old thing');
  await require('../src/commitments.ts').setStatus(CLOSED, 'dropped');
  const open = await repo.runSessions.openCards();
  assert.deepStrictEqual(open.map((c) => Number(c.id)), [TRACK, RENTAL, ACCT], 'mine, open, newest first');
  assert.strictEqual(open[0].repo_path, '/home/k/dev-tools');

  // termhub, stubbed: two agent sessions and Build's own run.
  const transcript = path.join(dir, 'sess.jsonl');
  const writeT = (prompts) => fs.writeFileSync(transcript, prompts.map((p) => J({ type: 'user', message: { content: p } })).join('\n') + '\n');
  writeT(['Plan the release notes for the website']);
  const sessions = [
    { id: 's1', kind: 'claude', title: 'notes', cwd: '/home/k/site', alive: true, idleState: 'working', core: { model: 'claude-opus-5-5', costUsd: 3.5, ctxTokens: 50_000, ctxWindow: 1_000_000, ctxPct: 5 } },
    { id: 's2', kind: 'claude', title: 'card', cwd: '/home/k/dev-tools', alive: true, links: { card: String(TRACK) } },
    { id: 'b1', kind: 'claude', title: 'build', cwd: '/w/build-3', alive: true, links: { external: 'build-3' } },
  ];
  let lists = 0;
  th.api = async (p) => { if (p === '/api/sessions') { lists++; return { machine: 'testbox', sessions }; } throw Object.assign(new Error('404'), { status: 404 }); };
  const stub = {
    base: 'http://stub', api: async (p) => {
      if (p.includes('/s1/')) return { harness: 'claude', agentSessionId: 'u1', transcript: { file: transcript, last_at: fs.statSync(transcript).mtimeMs.toString(), turns: [{ at: 'x', text: 'Drafting the notes' }] } };
      throw Object.assign(new Error('404'), { status: 404 });
    },
    sessionUrl: async (id) => `http://stub/#session=${id}`,
    claudeTranscript: async () => '',
  };
  th.forMachine = () => stub;

  let calls = 0;
  let reply = '{"card": null, "confidence": 0.85, "reason": "website release notes are not a card"}';
  llm.complete = async (o) => { calls++; assert.strictEqual(o.purpose, 'build-plan-match'); assert.ok(o.prompt.includes('Plan the release notes')); return reply; };
  config.build.planMatchEnabled = true;

  const host = os.hostname();
  let r = await RS.sweep();
  assert.strictEqual(r.sessions, 2, 'Build\'s own run is not observed');
  assert.deepStrictEqual([r.results[`${host}/s1`], r.results[`${host}/s2`]], ['model', 'rule link']);
  assert.strictEqual(calls, 1, 'the rule decided s2 without a call');

  r = await RS.sweep();
  assert.deepStrictEqual([r.results[`${host}/s1`], r.results[`${host}/s2`], calls], ['not due', 'unchanged', 1], 'same input: no call');

  // A new prompt within the gap waits; after the gap it is judged again.
  writeT(['Plan the release notes for the website', 'actually: Track Run sessions in the Build tab first']);
  RS.reset();
  r = await RS.sweep();
  assert.strictEqual(r.results[`${host}/s1`], 'rule quotes-title', 'the new prompt quotes a card: a rule, free');
  writeT(['Plan the release notes for the website', 'and the changelog']);
  RS.reset();
  r = await RS.sweep();
  assert.deepStrictEqual([r.results[`${host}/s1`], calls], ['model', 2], 'a rule verdict that stops holding goes to the model at once');
  writeT(['Plan the release notes for the website', 'and the changelog', 'and the blog']);
  RS.reset();
  r = await RS.sweep();
  assert.deepStrictEqual([r.results[`${host}/s1`], calls], ['not due', 2], 'within the gap');

  // The board's read.
  RS.reset();
  let b = await RS.list();
  const s1 = b.sessions.find((x) => x.id === 's1');
  const s2 = b.sessions.find((x) => x.id === 's2');
  assert.deepStrictEqual([s1.verdict.state, s1.verdict.source, s1.cost_usd, s1.cost_is, s1.working, s1.url], ['unplanned', 'model', 3.5, 'notional', true, 'http://stub/#session=s1']);
  assert.deepStrictEqual([s2.verdict.state, s2.verdict.card.id, s2.verdict.card.title], ['planned', TRACK, 'Track Run sessions in the Build tab']);
  assert.deepStrictEqual(b.cards.map((c) => c.id), [TRACK, RENTAL, ACCT]);

  // The correction: through the board's route, `pa run match` and the chat tool; it wins and stops the calls.
  await assert.rejects(RS.setMatch({ session: 's1', card: CLOSED }), /not open/);
  await assert.rejects(RS.setMatch({ session: 's1' }), /one of/);
  await assert.rejects(RS.setMatch({ session: 'nope', unplanned: true }), /no open Run session/);
  const board = require('../src/dashboard/buildBoard.ts');
  const res = { status: 0, body: null };
  const send = (_res, status, body) => { res.status = status; res.body = body; };
  const handled = await board.route({ method: 'POST', headers: { 'x-pa': '1' } }, {}, new URL('http://x/api/build/sessions/match'), { send, readJson: async () => ({ session: 's1', card: RENTAL }) });
  assert.ok(handled);
  assert.deepStrictEqual([res.status, res.body.verdict.state, res.body.verdict.card.id, res.body.verdict.source, res.body.auto.state], [200, 'planned', RENTAL, 'manual', 'unplanned']);
  const lines = [];
  const cli = require('../src/cli/run.ts').make((s) => lines.push(s), (s) => { throw new Error(s); });
  await cli.run(['match', `${host}/s2`], { unplanned: true });
  assert.match(lines.pop(), /s2: unplanned \(by hand\)/);
  const tools = require('../src/mcp/chatTools.ts');
  const t = await tools.handle('build_session_match', { session: 's2', auto: true });
  assert.deepStrictEqual([t.plan, t.matched_by], ['planned', 'rule']);
  writeT(['something else entirely']);
  RS.reset();
  r = await RS.sweep({ now: Date.now() + 3_600_000 });
  assert.deepStrictEqual([r.results[`${host}/s1`], calls], ['manual', 2], 'a corrected session is never sent to the model');

  // The Plan page: the card shows its Run sessions; the chat sees them under build_runs.
  const byCard = await RS.forCards([RENTAL, TRACK, ACCT]);
  assert.deepStrictEqual([byCard.get(String(RENTAL))[0].session, byCard.get(String(TRACK))[0].session, byCard.has(String(ACCT))], ['s1', 's2', false]);
  const br = await tools.handle('build_runs', {});
  assert.deepStrictEqual(br.run_sessions.map((x) => [x.id, x.plan, x.card && x.card.id, x.matched_by]).sort(), [['s1', 'planned', RENTAL, 'manual'], ['s2', 'planned', TRACK, 'rule']]);
  await cli.run(['sessions'], {});
  assert.ok(lines.some((l) => /s1 {2}claude {2}notes/.test(l)) && lines.some((l) => new RegExp(`card #${RENTAL} Fix the rental invoice export {2}\\(manual`).test(l)));

  // A failing model backs off; the budget gate is asked.
  await RS.setMatch({ session: 's1', auto: true });
  llm.complete = async () => { calls++; throw new Error('azure down'); };
  writeT(['a brand new prompt']);
  RS.reset();
  const later = Date.now() + 7_200_000;
  r = await RS.sweep({ now: later });
  assert.strictEqual(r.results[`${host}/s1`], 'skipped: failed');
  writeT(['a brand new prompt', 'and another']);
  r = await RS.sweep({ now: later + 1000 });
  assert.strictEqual(r.results[`${host}/s1`], 'skipped: backing off', 'one failure backs every session off');
  b = await RS.list({ now: later });
  assert.strictEqual(b.sessions.find((x) => x.id === 's1').verdict.state, 'unplanned', 'the last verdict stays when the model fails');
  assert.ok(lists >= 1);

  console.log('runSessions ok');
})().catch((err) => { console.error(err); process.exit(1); });
