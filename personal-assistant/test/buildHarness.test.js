'use strict';

// src/build/harness.ts: which harness a Build run's model means, the opencode run's config and command,
// and the tracking view from an `opencode export`.

const assert = require('assert');
const H = require('../src/build/harness.ts');

// ---- model names ----
assert.strictEqual(H.modelName('Sonnet'), 'sonnet');
assert.strictEqual(H.modelName('claude-fable-5-2'), 'fable');
assert.strictEqual(H.modelName('openrouter/deepseek/deepseek-v4.1-flash-1017'), 'openrouter/deepseek/deepseek-v4.1-flash-1017');
assert.strictEqual(H.modelName('workhorse-bm'), 'workhorse-bm', 'a tier of the repo stack (termhub/model-stack.json)');
assert.strictEqual(H.modelName('gpt-9'), null, 'an unknown word is not a model');
assert.strictEqual(H.modelName('a b'), null);
assert.strictEqual(H.harnessOf({ model: 'sonnet' }), 'claude');
assert.strictEqual(H.harnessOf({ model: 'openrouter/z-ai/glm-5.3-flash' }), 'opencode');

// ---- effort onto a model's variants ----
assert.strictEqual(H.nearestVariant('high', ['none', 'low', 'high', 'max']), 'high');
assert.strictEqual(H.nearestVariant('medium', ['none', 'low', 'high', 'max']), 'high', 'missing medium: the closer stronger one');
assert.strictEqual(H.nearestVariant('xhigh', ['low', 'high', 'max']), 'max');
assert.strictEqual(H.nearestVariant('low', []), 'low', 'unknown variants: keep the ask');
assert.strictEqual(H.nearestVariant(null, ['low']), null);

(async () => {
  // ---- resolving against a stack ----
  const stack = { tiers: [
    { alias: 'cheap', harness: 'opencode', model: 'openrouter/deepseek/x', thinking: 'high', maxTokens: 65536, variants: ['low', 'high'], context: 1048576 },
    { alias: 'cc-sonnet', harness: 'claude', model: 'sonnet' },
    { alias: 'gone', harness: 'opencode', model: 'openrouter/a/b', available: false, why: 'no OpenRouter key' },
  ] };
  const known = (n) => H.resolveModel(n, stack);
  // modelName only knows the repo's tiers; these are test tiers, so check resolveModel's own paths with real names.
  assert.deepStrictEqual(await H.resolveModel('opus', stack), { harness: 'claude', model: 'opus', variant: null, maxTokens: null, tier: null, variants: [], context: null });
  const oc = await H.resolveModel('openrouter/deepseek/x', stack);
  assert.deepStrictEqual([oc.harness, oc.tier, oc.variants, oc.context], ['opencode', null, ['low', 'high'], 1048576], 'a provider/model in the stack borrows its tier\'s facts, not its steer');
  await assert.rejects(known('gpt-9'), /model must be/);
  const realStack = { tiers: [{ alias: 'workhorse-bm', harness: 'opencode', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', thinking: 'high', maxTokens: 65536, variants: ['high'], context: 1048576 }, { alias: 'cc-sonnet', harness: 'claude', model: 'sonnet' }, { alias: 'lightweight-c', harness: 'opencode', model: 'x/y', available: false, why: 'no OpenRouter key' }] };
  const t = await H.resolveModel('workhorse-bm', realStack);
  assert.deepStrictEqual([t.harness, t.model, t.variant, t.maxTokens, t.tier], ['opencode', 'openrouter/deepseek/deepseek-v4.1-flash-1017', 'high', 65536, 'workhorse-bm']);
  assert.strictEqual((await H.resolveModel('cc-sonnet', realStack)).harness, 'claude');
  await assert.rejects(H.resolveModel('lightweight-c', realStack), /not available: no OpenRouter key/);

  // ---- the run's opencode config ----
  const r = {
    tools: { allow: ['Bash(npm test:*)'], deny: ['WebFetch', 'Bash(git push:*)', 'Frobnicate'] },
    subagents: [{ name: 'explorer', description: 'Searches', model: 'haiku', prompt: 'Search.', tools: ['Read', 'Grep', 'Glob'] }],
  };
  const { config, notes } = H.opencodeConfig(r, { mcp: { gh: { command: 'gh-mcp', args: ['--x'], env: { A: '1' } }, web: { type: 'http', url: 'https://m.example/mcp' } }, pa: 'node "/pa.js"' });
  assert.deepStrictEqual(config.permission, { webfetch: 'deny', bash: { 'npm test *': 'allow', 'git push *': 'deny' } });
  assert.deepStrictEqual(config.mcp.gh, { type: 'local', command: ['gh-mcp', '--x'], environment: { A: '1' }, enabled: true });
  assert.deepStrictEqual(config.mcp.web, { type: 'remote', url: 'https://m.example/mcp', enabled: true });
  assert.strictEqual(config.agent.explorer.mode, 'subagent');
  assert.strictEqual(config.agent.explorer.model, undefined, 'a Claude model does not carry into opencode');
  assert.deepStrictEqual(Object.keys(config.agent.explorer.tools).filter((k) => config.agent.explorer.tools[k]), ['read', 'grep', 'glob']);
  assert.ok(notes.some((x) => /Frobnicate/.test(x)) && notes.some((x) => /haiku is a Claude model/.test(x)));
  const ro = H.opencodeConfig({ tools: { allow: [], deny: [] }, subagents: [] }, { pa: 'node "/pa.js"', readOnly: true }).config.permission;
  assert.strictEqual(ro.edit, 'deny');
  const keys = Object.keys(ro.bash);
  assert.strictEqual(keys[0], '*', 'the catch-all comes first: the last matching pattern wins');
  assert.strictEqual(ro.bash['*'], 'deny');
  assert.strictEqual(ro.bash['node "/pa.js" run *'], 'allow', 'a read-only run can still report back');
  assert.strictEqual(ro.bash['git log*'], 'allow');

  // ---- the command and env ----
  const l = H.launch(t, { promptPath: 'C:\\w\\build-7.PROMPT.md', config: { a: 1 }, effort: 'medium', variants: ['low', 'high'] });
  assert.strictEqual(l.command, 'opencode --auto -m openrouter/deepseek/deepseek-v4.1-flash-1017 --prompt "Read C:/w/build-7.PROMPT.md for your full instructions, then do the task it describes."');
  assert.deepStrictEqual(JSON.parse(l.env.JARVIS_STEER), { variant: 'high', maxTokens: 65536, tier: 'workhorse-bm' });
  assert.deepStrictEqual(JSON.parse(l.env.OPENCODE_CONFIG_CONTENT), { a: 1 });

  // ---- tracking from an export ----
  const ex = {
    info: { id: 'ses_1', cost: 0.0123, model: { providerID: 'openrouter', id: 'z/x' }, time: { created: 1000, updated: 9000 }, tokens: { input: 900, output: 40, reasoning: 10, cache: { read: 5000, write: 0 } } },
    messages: [
      { info: { role: 'user', time: { created: 1000 } }, parts: [{ type: 'text', text: 'go' }] },
      { info: { role: 'assistant', providerID: 'openrouter', modelID: 'z/x', time: { created: 2000, completed: 5000 }, tokens: { input: 800, cache: { read: 5000, write: 0 } } },
        parts: [{ type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'npm   test' }, time: { start: 3000, end: 4000 } } }, { type: 'tool', tool: 'read', callID: 'c2', state: { status: 'error', input: { filePath: '/a' }, time: { start: 4000, end: 4100 } } }] },
    ],
  };
  const p = H.parseExport(ex);
  assert.deepStrictEqual([p.model, p.turns, p.messages, p.context_tokens, p.cost_usd], ['openrouter/z/x', 1, 1, 5800, 0.0123]);
  assert.deepStrictEqual(p.tokens, { in: 900, out: 50, cache_read: 5000, cache_write: 0 });
  assert.deepStrictEqual(p.calls.map((c) => [c.name, c.args, c.ok, c.ms]), [['bash', 'npm test', true, 1000], ['read', '/a', false, 100]]);
  const view = require('../src/build/track.ts').summarize([{ id: 'main', kind: 'main', type: 'main', parsed: p }], { runLive: true });
  assert.strictEqual(view.totals.cost_usd, 0.0123, 'the real cost carries into the run totals (and the cost cap)');
  assert.strictEqual(view.totals.calls, 2);
  console.log('buildHarness ok');
})().catch((e) => { console.error(e); process.exit(1); });
