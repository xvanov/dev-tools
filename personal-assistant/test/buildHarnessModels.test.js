'use strict';

// src/build/harness.ts (restored from before eb635c2, which reused the file name for the board views): which harness a Build run's model means, the opencode run's config and command,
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
  const { read: guardRead, ...permission } = config.permission; // the secrets guard's read rules: test/buildSecretGuard.test.js
  assert.deepStrictEqual(permission, { webfetch: 'deny', bash: { 'npm test *': 'allow', 'git push *': 'deny' } });
  assert.strictEqual(guardRead['*.env'], 'deny');
  assert.deepStrictEqual(config.mcp.gh, { type: 'local', command: ['gh-mcp', '--x'], environment: { A: '1' }, enabled: true });
  assert.deepStrictEqual(config.mcp.web, { type: 'remote', url: 'https://m.example/mcp', enabled: true });
  assert.strictEqual(config.agent.explorer.mode, 'subagent');
  assert.strictEqual(config.agent.explorer.model, undefined, 'a Claude model does not carry into opencode');
  assert.deepStrictEqual(Object.keys(config.agent.explorer.tools).filter((k) => config.agent.explorer.tools[k]), ['read', 'grep', 'glob']);
  assert.ok(notes.some((x) => /Frobnicate/.test(x)) && notes.some((x) => /haiku is a Claude model/.test(x)), 'no equivalents given: the run model, with a note');
  // ---- subagent models: a Claude alias through the stack's equivalents ----
  const EQ = { haiku: 'openrouter/anthropic/claude-haiku-5.5', sonnet: 'openrouter/anthropic/claude-sonnet-5.5', opus: 'openrouter/anthropic/claude-opus-5.5', fable: 'openrouter/anthropic/claude-fable-5.2' };
  const subs = {
    tools: { allow: [], deny: [] }, subagentModel: 'sonnet',
    subagents: [
      { name: 'explorer', description: 'd', model: 'haiku', prompt: 'p', tools: [] },
      { name: 'own', description: 'd', model: 'openrouter/z-ai/glm-5.3-flash', prompt: 'p', tools: [] },
      { name: 'plain', description: 'd', model: null, prompt: 'p', tools: [] },
      { name: 'same', description: 'd', model: 'inherit', prompt: 'p', tools: [] },
    ],
  };
  const sm = H.opencodeConfig(subs, { equivalents: EQ });
  assert.strictEqual(sm.config.agent.explorer.model, 'openrouter/anthropic/claude-haiku-5.5', 'haiku maps to its OpenRouter equivalent');
  assert.strictEqual(sm.config.agent.own.model, 'openrouter/z-ai/glm-5.3-flash', 'a provider/model stays');
  assert.strictEqual(sm.config.agent.plain.model, EQ.sonnet, "no model of its own: the profile's subagent model (CLAUDE_CODE_SUBAGENT_MODEL's twin)");
  assert.strictEqual(sm.config.agent.same.model, undefined, 'inherit is the run model');
  assert.deepStrictEqual([sm.config.agent.general, sm.config.agent.explore], [{ model: EQ.sonnet }, { model: EQ.sonnet }], "opencode's built-in subagents get the default too");
  assert.deepStrictEqual(sm.notes, []);
  const noEq = H.opencodeConfig({ ...subs, subagentModel: null }, { equivalents: { sonnet: EQ.sonnet } });
  assert.strictEqual(noEq.config.agent.explorer.model, undefined, 'no equivalent: the run model');
  assert.ok(noEq.notes.some((x) => /explorer: haiku is a Claude model with no opencode equivalent/.test(x)));
  assert.strictEqual(noEq.config.agent.general, undefined, 'no default subagent model: built-ins untouched');
  // The Claude side, the other way: a provider/model subagent is the alias it is the equivalent of, else left out.
  const P = require('../src/build/profiles.ts');
  assert.match(P.agentFile({ name: 'x', description: 'd', model: EQ.opus, prompt: 'p', tools: [] }, EQ), /\nmodel: opus\n/);
  assert.doesNotMatch(P.agentFile({ name: 'x', description: 'd', model: 'openrouter/z/y', prompt: 'p', tools: [] }, EQ), /model:/);

  // ---- read-only runs: opencode's own matcher (last match wins; ` *` at the end also matches the bare command) ----
  const match = (input, pattern) => {
    let e = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    if (e.endsWith(' .*')) e = e.slice(0, -3) + '( .*)?';
    return new RegExp('^' + e + '$', 's').test(input);
  };
  const decide = (rules, cmd) => { let out = 'ask'; for (const [p, how] of Object.entries(rules)) if (match(cmd, p)) out = how; return out; };
  const roCfg = H.opencodeConfig({ tools: { allow: ['Bash(npm test:*)'], deny: [] }, subagents: [] }, { pa: 'node "/pa.js"', readOnly: true }).config;
  assert.deepStrictEqual(roCfg.tools, { 'jarvis_*': false }, 'core_four writes files: a read-only run goes without it (as Claude dontAsk denies it)');
  assert.strictEqual(H.opencodeConfig({ tools: { allow: [], deny: [] }, subagents: [] }, {}).config.tools, undefined, 'a writing run keeps it');
  const ro = roCfg.permission;
  assert.strictEqual(ro.edit, 'deny');
  const keys = Object.keys(ro.bash);
  assert.strictEqual(keys[0], '*', 'the catch-all comes first: the last matching pattern wins');
  assert.strictEqual(keys[keys.length - 1], 'node "/pa.js" run *', 'the way home is last, so nothing overrides it');
  assert.strictEqual(ro.bash['*'], 'deny');
  for (const cmd of ['ls', 'ls -la src', 'pwd', 'tree -L 2', 'cat a.ts', 'head -n 5 a', 'wc -l a', 'stat a', 'file a', 'du -sh .', 'rg -n foo src', 'fd ts$', 'find . -name "*.ts"', 'jq .a x.json',
    'sed -n 1,20p a.ts', 'which node', 'echo hi', 'node --version', 'git status', 'git status --short', 'git log --oneline -5', 'git diff HEAD~1', 'git show HEAD:a', 'git ls-files', 'git rev-parse HEAD',
    'git blame a.ts', 'git grep -n foo', 'git config --get user.name', 'git branch', 'git branch -a', 'git remote -v', 'npm test -- --changed', 'node "/pa.js" run note "done > half"', 'node "/pa.js" run done --result x']) {
    assert.strictEqual(decide(ro.bash, cmd), 'allow', `read-only run may: ${cmd}`);
  }
  for (const cmd of ['rm -rf x', 'touch a', 'mv a b', 'cp a b', 'mkdir d', 'awk 1 a', 'xargs rm', 'node -e 1', 'python3 x.py', 'sh -c ls', 'npm install', 'git commit -m x', 'git push', 'git checkout b', 'git reset --hard',
    'git branch -D main', 'git branch new', 'git tag v1', 'git config user.name x', 'git remote add o u', 'git stash', 'git -c core.pager=x log', 'tee out',
    'find . -exec rm {} ;', 'find -exec rm {} ;', 'find . -name x -delete', 'find . -execdir sh ;', 'find . -ok rm {} ;', 'find . -fprint out', 'fd -x rm', 'fd ts --exec rm', 'rg --pre ./x foo',
    'sed -i s/a/b/ f', 'sed -n -i s/a/b/p f', "sed -n '1w out' f", "sed -n '1e rm -rf x' f", 'sed s/a/b/ f', 'git diff --output=x', 'git log --output=x', 'git grep -Ovim foo', 'git diff --ext-diff', 'sort -o a a', 'file -C -m x',
    'cat a > b', 'echo x >> f', 'ls 2>/dev/null', 'git log > out']) {
    assert.strictEqual(decide(ro.bash, cmd), 'deny', `read-only run may not: ${cmd}`);
  }
  for (const p of H.READ_ONLY_BASH) assert.ok(!/^(awk|xargs|node|python3?|sh|bash|make|npx) .*\*/.test(p), `nothing that runs code, version checks only: ${p}`);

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
  // ---- the provider's reported cost wins over opencode's own when larger ----
  {
    const v = { totals: { cost_usd: 0.0003, in: 1 } };
    const out = H.withReportedCost(v, { capture: { reported: { cost_usd: 0.002, calls: 3 } } });
    assert.deepStrictEqual([out.totals.cost_usd, out.totals.cost_harness_usd, out.totals.cost_is], [0.002, 0.0003, 'reported by the provider (3 calls)']);
    assert.strictEqual(H.withReportedCost(v, null), v, 'no termhub view: opencode\'s figure');
    assert.strictEqual(H.withReportedCost(v, { capture: { reported: { cost_usd: 0.0001, calls: 1 } } }), v, 'a smaller reported figure (calls the proxy missed) keeps the larger');
  }
console.log('buildHarnessModels ok');
})().catch((e) => { console.error(e); process.exit(1); });
