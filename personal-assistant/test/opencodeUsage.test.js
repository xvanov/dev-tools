'use strict';
// OpenCode Go limits (src/build/opencodeUsage.ts): the payload parser and the
// expired-key message Run's sidebar shows.
const test = require('node:test');
const assert = require('node:assert');
const { parseGoUsage, opencodeUsage, resetCache } = require('../src/build/opencodeUsage.ts');

test('parseGoUsage: rolling, weekly, monthly in order, rate-limited is critical', () => {
  const m = parseGoUsage({
    monthly: { status: 'ok', percent: 40, resetsAt: '2027-01-01T00:00:00Z' },
    rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-07T20:00:00Z' },
    weekly: { status: 'ok', percent: 12.34, resetsAt: '2026-12-14T00:00:00Z' },
  });
  assert.deepStrictEqual(m.map((x) => x.kind), ['session', 'weekly', 'monthly']);
  assert.strictEqual(m[0].severity, 'critical');
  assert.strictEqual(m[0].limited, true);
  assert.strictEqual(m[1].percent, 12.3);
  assert.strictEqual(m[1].resets_at, '2026-12-14T00:00:00.000Z');
});

test('parseGoUsage: nested under usage, junk skipped', () => {
  assert.strictEqual(parseGoUsage({ usage: { weekly: { percent: 80 } } })[0].severity, 'warning');
  assert.deepStrictEqual(parseGoUsage(null), []);
  assert.deepStrictEqual(parseGoUsage({ rolling: { percent: 'x' } }), []);
});

test('opencodeUsage: an expired key says so; the key is never returned', async () => {
  const realFetch = global.fetch;
  process.env.PA_OPENCODE_GO_KEY = 'sk-secret-test';
  global.fetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { code: 'api_key_expired' } }) });
  try {
    resetCache();
    const v = await opencodeUsage();
    assert.strictEqual(v.ok, false);
    assert.match(v.reason, /expired/);
    assert.ok(!JSON.stringify(v).includes('sk-secret-test'));
  } finally {
    global.fetch = realFetch;
    delete process.env.PA_OPENCODE_GO_KEY;
    resetCache();
  }
});
