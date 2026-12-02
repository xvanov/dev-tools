'use strict';

// lib/coreFourDump.ts: the four as markdown (ia3-1's /context, /model-stack list, /system-prompt, /tools),
// and the opencode plugin's own-prompt override, output cap and core_four tool against a fake sessiond.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dump-test-'));
process.env.TERMHUB_DATA_DIR = tmp;
const D = require('../lib/coreFourDump.ts');

// ---- opencode messages -> context.md ----
{
  const messages = [
    { info: { role: 'user', time: { created: Date.UTC(2026, 0, 1, 12, 0, 0) } }, parts: [{ type: 'text', text: 'Fix the bug' }, { type: 'file', mime: 'image/png' }] },
    { info: { role: 'assistant', providerID: 'openrouter', modelID: 'z-ai/glm', time: { created: Date.UTC(2026, 0, 1, 12, 0, 5) }, cost: 0.002, tokens: { input: 1000, output: 200, reasoning: 30, cache: { read: 5000, write: 100 } } },
      parts: [{ type: 'text', text: 'Looking.' }, { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls -la' }, output: 'x'.repeat(2048) } }, { type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: '/a' }, error: 'nope' } }] },
    { info: { role: 'user', time: { created: 3 } }, parts: [{ type: 'compaction', auto: true }] },
    { info: { role: 'assistant', providerID: 'openrouter', modelID: 'z-ai/glm', time: { created: 4 }, cost: 0.001, tokens: { input: 50, output: 10, cache: { read: 0, write: 0 } } }, parts: [{ type: 'text', text: 'y'.repeat(5000) }] },
  ];
  const entries = D.fromOpencode(messages);
  assert.deepStrictEqual(entries.map((e) => e.role), ['user', 'assistant', 'compaction', 'assistant']);
  assert.ok(entries[0].text.includes('[image]'));
  assert.deepStrictEqual(entries[1].tools.map((t) => [t.name, t.ok, t.size]), [['bash', true, 2048], ['read', false, 4]]);
  const md = D.contextMd(entries, { session: 'ses_1', cwd: '/w', tier: 'LIGHT (C) | perf 58 | 1M ctx | thinking high', window: 1_000_000, prices: { input: 0.15, output: 0.5, cache_read: 0.01, cache_write: 0.2 } });
  const head = md.split('\n').slice(0, 6);
  assert.ok(head[0].startsWith('- session | ses_1'));
  assert.strictEqual(head[2], '- model   | LIGHT (C) | perf 58 | 1M ctx | thinking high');
  assert.ok(head[3].startsWith('- context | 50 / 1,000,000 tokens (0.0%) | 4 entries | 3 messages | 2 tool calls'), head[3]);
  assert.ok(head[4].includes('reasoning 30'));
  assert.ok(/total \$0\.003000/.test(head[5]), head[5]);
  assert.ok(md.includes('## 2 | assistant | '));
  assert.ok(md.includes('`in 1,000 | out 200 | cache r 5,000 w 100 | reasoning 30 | cost $0.002000 | running $0.002000`'));
  assert.ok(md.includes('    → bash(command="ls -la") ⇒ ok | 2.0 KB'));
  assert.ok(md.includes('⇒ error | 4 B'));
  assert.ok(md.includes('⟨compacted⟩'));
  assert.ok(md.includes('… [1,000 more chars]'), 'a long message is capped at 4,000 characters');
  assert.ok(!D.contextMd(entries, { session: 's', cwd: '/w', tier: 't', window: null, full: true }).includes('more chars]'), 'full lifts the cap');
}

// ---- a Claude transcript -> entries ----
{
  const lines = [
    { type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pwd' } }], usage: { input_tokens: 10, output_tokens: 9 } } },
    { type: 'user', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '/x' }] } },
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T00:00:03Z', compactMetadata: { preTokens: 9000 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const e = D.fromClaude(lines, () => 0.5);
  assert.deepStrictEqual(e.map((x) => x.role), ['user', 'assistant', 'compaction'], 'one reply written as two lines is one entry; a tool result is not a user message');
  assert.deepStrictEqual([e[1].text, e[1].tools[0].name, e[1].tools[0].ok, e[1].tools[0].size, e[1].usage.out, e[1].cost], ['Hi', 'Bash', true, 2, 9, 0.5]);
  assert.strictEqual(e[2].tokens, 9000);
}

// ---- model.md, system-prompt.md, tools.md ----
{
  const stack = { file: '/s.json', default: 'b', tiers: [
    { alias: 'a', label: 'SOTA (S+)', harness: 'opencode', model: 'x/a', perf: 100, cost_in: 8, cost_out: 40, context: 1_000_000, thinking: 'high', maxTokens: 65536 },
    { alias: 'b', label: 'LIGHT (C)', harness: 'opencode', model: 'x/b', perf: 58, cost_in: 0.15, cost_out: 0.5, context: 131072, available: false },
  ] };
  const md = D.modelMd(stack, { model: 'x/b', tier: null, effort: 'low', harness: 'opencode' });
  assert.ok(md.startsWith('- active  | LIGHT (C) (b) | thinking low'));
  assert.ok(md.includes('✦ LIGHT (C)'), 'the active tier is marked');
  assert.ok(md.includes('$8/in $40/out | 1M Ctx'));
  assert.ok(md.includes('131K Ctx') && md.includes('unavailable'));
  assert.ok(!D.modelMd(stack, { model: 'x/b', tier: null, effort: null, harness: 'opencode' }, false).includes('| x/a'), 'reveal off hides model names');
  assert.ok(D.modelMd(stack, { model: 'y/z', tier: null, effort: null, harness: 'opencode' }).includes('y/z (not in stack)'));
  assert.strictEqual(D.tierLine(stack, 'x/a', 'opencode', null, 'high', 1_000_000), 'SOTA (S+) | perf 100 | 1M ctx | thinking high');
  const sp = D.systemPromptMd({ system: 'You are X.\n```js\nx\n```', prompt_mode: 'override', agent: 'build', model: 'x/a' }, { cwd: '/w' });
  assert.ok(sp.includes('- mode    | full override'));
  assert.ok(sp.includes('````markdown'), 'a prompt holding a code fence gets a longer fence');
  assert.ok(D.systemPromptMd(null, { cwd: '/w' }).includes('not captured yet'));
  const tm = D.toolsMd({ tool_names: ['bash', 'read'], tools_ts: 'declare function bash(): void;', tools_tokens_est: 120 }, { used: { bash: 3 }, disabled: ['webfetch'] });
  assert.ok(tm.includes('- offered | 2 tools') && tm.includes('bash ×3') && tm.includes('- off     | webfetch') && tm.includes('```ts'));
}

// ---- the plugin: own prompt, output cap, helpers untouched, core_four tool ----
(async () => {
  const steer = { systemPrompt: 'You are a parrot.', appendPrompt: 'Say PINEAPPLE.', maxTokens: 1234 };
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cf/sY/_steer') return res.end(JSON.stringify(steer));
      if (req.url.startsWith('/cf/sY/_dump')) return res.end(JSON.stringify({ files: { 'context.md': 'C', 'model.md': 'M', 'system-prompt.md': 'S', 'tools.md': 'T' } }));
      if (req.url === '/cf/sY/_record') got.push(JSON.parse(b));
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.JARVIS_CF_URL = `http://127.0.0.1:${srv.address().port}/cf/sY`;
  const { pathToFileURL } = require('url');
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js')).href + '?t=' + Date.now());
  const hooks = await mod.JarvisCoreFour();

  const msg = { system: 'Existing.' };
  await hooks['chat.message']({}, { message: msg, parts: [] });
  assert.strictEqual(msg.system, 'Existing.', 'with an own prompt, the append goes into it, not onto the message');

  const helper = { system: ['You are a title generator. You output ONLY a thread title.'] };
  await hooks['experimental.chat.system.transform']({ sessionID: 's' }, helper);
  assert.deepStrictEqual(helper.system, ['You are a title generator. You output ONLY a thread title.'], 'helper calls keep their prompt');
  await hooks['chat.params']({ sessionID: 's', agent: 'title', model: { providerID: 'p', id: 'm' }, message: {} }, { options: {}, maxOutputTokens: 32000 });

  const main = { system: ['You are opencode, an interactive CLI tool.', 'More'] };
  await hooks['experimental.chat.system.transform']({ sessionID: 's' }, main);
  assert.deepStrictEqual(main.system, ['You are a parrot.\n\nSay PINEAPPLE.'], 'the main agent gets the own prompt, with the append');
  const out = { options: {}, maxOutputTokens: 32000 };
  await hooks['chat.params']({ sessionID: 's', agent: 'build', model: { providerID: 'p', id: 'm' }, message: {} }, out);
  assert.strictEqual(out.maxOutputTokens, 1234, 'the output cap applies');
  for (let i = 0; i < 50 && got.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepStrictEqual(got.map((g) => [g.agent, g.prompt_mode]), [['title', 'default'], ['build', 'override']]);

  assert.ok(hooks.tool && hooks.tool.core_four, 'the core_four tool is registered');
  const dir = path.join(tmp, 'work');
  const res = await hooks.tool.core_four.execute({ output_dir: 'out/four' }, { directory: dir, sessionID: 's' });
  const written = res.split('\n');
  assert.deepStrictEqual(written.map((f) => path.basename(f)), ['context.md', 'model.md', 'system-prompt.md', 'tools.md']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'out', 'four', 'tools.md'), 'utf8'), 'T', 'relative to the session directory');

  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourDump ok');
})().catch((e) => { console.error(e); process.exit(1); });
