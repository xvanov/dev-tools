'use strict';

// lib/coreFour/ shared parts: change.ts (the one Change), stack.ts, render.ts, toolsTs.ts, wire/anthropic.ts,
// wire/openai.ts, capture.ts, and proxy.ts end to end against fake upstreams (Anthropic and OpenRouter).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-core-test-'));
process.env.TERMHUB_DATA_DIR = tmp;
delete process.env.TERMHUB_CORE_FOUR;
const change = require('../lib/coreFour/change.ts');
const stackLib = require('../lib/coreFour/stack.ts');
const render = require('../lib/coreFour/render.ts');
const { toolsToTs, schemaToTs } = require('../lib/coreFour/toolsTs.ts');
const anthropic = require('../lib/coreFour/wire/anthropic.ts');
const openai = require('../lib/coreFour/wire/openai.ts');
const capture = require('../lib/coreFour/capture.ts');
const proxy = require('../lib/coreFour/proxy.ts');

const usage = (i, o, cr, cw) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });

// ---- the Change ----
{
  const P = (b, o) => change.parseChange(b, o);
  const stack = { default: 'cheap', tiers: [
    { alias: 'cheap', harness: 'opencode', model: 'openrouter/deepseek/x', thinking: 'high', maxTokens: 4096 },
    { alias: 'cc', harness: 'claude', model: 'sonnet', thinking: 'medium' },
  ] };
  let r = P({ model: 'opencode-go/glm-5.3', variant: 'high', tools: { bash: false } });
  assert.deepStrictEqual(r.change, { model: 'opencode-go/glm-5.3', tier: null, effort: 'high', tools: { bash: false } }, '`variant` is read as effort; another model leaves the tier');
  let st = change.mergeChange(null, r.change);
  assert.deepStrictEqual(st, { model: 'opencode-go/glm-5.3', effort: 'high', tools: { bash: false } });
  st = change.mergeChange(st, P({ effort: null, appendPrompt: 'be brief' }).change);
  assert.deepStrictEqual(st, { model: 'opencode-go/glm-5.3', tools: { bash: false }, appendPrompt: 'be brief' }, 'null clears one field, the rest stay');
  assert.deepStrictEqual(change.mergeChange(st, P({ clear: true }).change), {});
  assert.ok(P({ model: 'x;rm -rf' }).error);
  assert.ok(P({ tools: { 'a;b': false } }).error);
  assert.ok(P({ tools: { bash: 'no' } }).error);
  assert.ok(P({ agent: '../x' }).error);
  assert.ok(P({ effort: 'Very High' }).error);
  assert.ok(P({ permissionMode: 'yolo' }).error);
  assert.ok(P({ modle: 'x' }).error, 'an unknown field is an error, not ignored');
  assert.deepStrictEqual(P({ tools: { 'Bash(rm:*)': false, WebFetch: false } }).change.tools, { 'Bash(rm:*)': false, WebFetch: false }, 'Claude permission rules are tool names too');
  // A tier: its model, effort and cap in one go; it must run in the harness asking.
  assert.deepStrictEqual(change.mergeChange({ appendPrompt: 'keep me', effort: 'low' }, P({ tier: 'cheap' }, { stack, harness: 'opencode' }).change),
    { appendPrompt: 'keep me', model: 'openrouter/deepseek/x', tier: 'cheap', effort: 'high', maxTokens: 4096 }, 'a tier sets model, effort and cap');
  assert.deepStrictEqual(change.mergeChange({ maxTokens: 999 }, P({ tier: 'cc' }, { stack, harness: 'claude' }).change), { tier: 'cc', model: 'sonnet', effort: 'medium' }, 'a tier with no cap clears the cap');
  assert.ok(P({ tier: 'cc' }, { stack, harness: 'opencode' }).error, 'a claude tier cannot steer opencode');
  assert.ok(P({ tier: 'nope' }, { stack, harness: 'opencode' }).error);
  assert.strictEqual(change.mergeChange({ tier: 'cheap', model: 'openrouter/deepseek/x' }, P({ model: 'a/b' }).change).tier, undefined, 'another model leaves the tier');
  assert.deepStrictEqual(P({ systemPrompt: 'You are X.', maxTokens: 2000 }).change, { systemPrompt: 'You are X.', maxTokens: 2000 });
  assert.ok(P({ maxTokens: 10 }).error, 'cap too small');
  assert.strictEqual(P({ systemPrompt: '' }).change.systemPrompt, null, 'an empty prompt is no prompt');
  assert.match(change.describe({ tier: 'cheap', systemPrompt: 'abc', tools: { bash: false } }), /tier cheap · own system prompt \(3 chars\) · tools −bash/);
}

// ---- the model stack ----
{
  const st = stackLib.loadStack();
  assert.ok(st.tiers.length >= 5, 'the repo stack loads');
  assert.ok(st.tiers.every((t) => t.harness === 'claude' || t.harness === 'opencode'));
  assert.strictEqual(st.equivalents.haiku, 'openrouter/anthropic/claude-haiku-5.5', 'equivalents: a Claude alias -> an opencode model');
  assert.deepStrictEqual(Object.keys(st.equivalents).sort(), ['fable', 'haiku', 'opus', 'sonnet']);
  fs.writeFileSync(path.join(tmp, 'model-stack.json'), JSON.stringify({
    tiers: [{ alias: 'a', harness: 'opencode', model: 'opencode/big-pickle', perf: 50 }, { alias: 'b', harness: 'opencode', model: 'noslash' }, { alias: 'c', harness: 'pi', model: 'x/y' }],
    equivalents: { haiku: 'openrouter/x/y', sonnet: 'not a model', 'Bad Alias': 'a/b' },
  }));
  const mine = stackLib.loadStack();
  assert.strictEqual(mine.file, path.join(tmp, 'model-stack.json'), 'the per-machine file wins');
  assert.deepStrictEqual(mine.tiers.map((t) => t.alias), ['a']);
  assert.deepStrictEqual(mine.equivalents, { haiku: 'openrouter/x/y' }, 'an equivalent must be provider/model');
  assert.strictEqual(mine.skipped.length, 4, 'bad rows are dropped with a reason');
  fs.unlinkSync(path.join(tmp, 'model-stack.json'));

  const raw = { default: 'cheap', tiers: [
    { alias: 'cheap', harness: 'opencode', model: 'openrouter/deepseek/x', perf: 50 },
    { alias: 'gone', harness: 'opencode', model: 'openrouter/none/z', perf: 100 },
    { alias: 'cc', harness: 'claude', model: 'haiku', thinking: 'low', perf: 75 },
  ] };
  const checked = stackLib.checkStack(raw, '/s.json');
  assert.strictEqual(stackLib.defaultTier(checked, 'opencode').alias, 'cheap');
  assert.strictEqual(stackLib.defaultTier(checked, 'claude'), null, 'the default tier runs in one harness');
  const reg = new Map([['openrouter/deepseek/x', { name: 'DS', cost: { input: 0.02, output: 0.2 }, limit: { context: 1_000_000 }, variants: ['high'] }]]);
  const res = stackLib.resolveStack(checked, reg);
  const by = Object.fromEntries(res.tiers.map((t) => [t.alias, t]));
  assert.deepStrictEqual([by.cheap.perf, by.cheap.cost_in, by.cheap.context, by.cheap.available, by.cheap.default], [50, 0.02, 1_000_000, true, true]);
  assert.strictEqual(by.gone.available, false);
  assert.match(by.gone.why, /OPENROUTER_KEY/);
  assert.deepStrictEqual([by.cc.name, by.cc.cost_in, by.cc.available], ['Claude Haiku 5.5', 1, true], 'claude tiers are priced from the list');
  assert.strictEqual(stackLib.resolveStack(checked, null).tiers[0].available, null, 'no registry: unknown, not unavailable');
  assert.strictEqual(stackLib.tierOf(checked, 'claude', 'haiku', null, 'low').alias, 'cc');
}

// ---- render: model.md, system-prompt.md, tools.md, context.md ----
{
  const stack = { file: '/s.json', default: 'b', tiers: [
    { alias: 'a', label: 'SOTA (S+)', harness: 'opencode', model: 'x/a', perf: 100, cost_in: 8, cost_out: 40, context: 1_000_000, thinking: 'high', maxTokens: 65536 },
    { alias: 'b', label: 'LIGHT (C)', harness: 'opencode', model: 'x/b', perf: 58, cost_in: 0.15, cost_out: 0.5, context: 131072, available: false },
  ] };
  const md = render.modelMd(stack, { model: 'x/b', tier: null, effort: 'low', harness: 'opencode' });
  assert.ok(md.startsWith('- active  | LIGHT (C) (b) | thinking low'));
  assert.ok(md.includes('✦ LIGHT (C)'), 'the active tier is marked');
  assert.ok(md.includes('$8/in $40/out | 1M Ctx'));
  assert.ok(md.includes('131K Ctx') && md.includes('unavailable'));
  assert.ok(!render.modelMd(stack, { model: 'x/b', tier: null, effort: null, harness: 'opencode' }, false).includes('| x/a'), 'reveal off hides model names');
  assert.ok(render.modelMd(stack, { model: 'y/z', tier: null, effort: null, harness: 'opencode' }).includes('y/z (not in stack)'));
  assert.strictEqual(render.tierLine(stack, 'x/a', 'opencode', null, 'high', 1_000_000), 'SOTA (S+) | perf 100 | 1M ctx | thinking high');
  const sp = render.systemPromptMd({ system: 'You are X.\n```js\nx\n```', prompt_mode: 'override', agent: 'build', model: 'x/a' }, { cwd: '/w' });
  assert.ok(sp.includes('- mode    | full override'));
  assert.ok(sp.includes('````markdown'), 'a prompt holding a code fence gets a longer fence');
  assert.ok(render.systemPromptMd(null, { cwd: '/w' }).includes('not captured yet'));
  assert.ok(render.systemPromptMd(null, { cwd: '/w', capturing: false }).includes('Restart to capture'), 'a session started without capture says how to get it, not "yet"');
  assert.ok(!render.systemPromptMd(null, { cwd: '/w', capturing: false }).includes('not captured yet'));
  assert.match(render.toolsMd(null, { used: { Bash: 3, Read: 5 }, capturing: false }), /used {4}\| Read ×5, Bash ×3 \(from the transcript\)/, 'the tools used are still listed');
  const tm = render.toolsMd({ tool_names: ['bash', 'read'], tools_ts: 'declare function bash(): void;', tools_tokens_est: 120 }, { used: { bash: 3 }, disabled: ['webfetch'] });
  assert.ok(tm.includes('- offered | 2 tools') && tm.includes('bash ×3') && tm.includes('- off     | webfetch') && tm.includes('```ts'));
  assert.strictEqual(render.argsOf({ command: 'ls   -la', n: 2 }), 'command="ls -la", n="2"');

  const entries = [
    { role: 'user', at: Date.UTC(2026, 0, 1, 12, 0, 0), text: 'Fix the bug\n[image]', thinking: 0, tools: [], usage: null, cost: 0, model: null },
    { role: 'assistant', at: Date.UTC(2026, 0, 1, 12, 0, 5), text: 'Looking.', thinking: 30, model: 'openrouter/z-ai/glm', cost: 0.002,
      tools: [{ name: 'bash', args: 'command="ls -la"', ok: true, size: 2048 }, { name: 'read', args: 'filePath="/a"', ok: false, size: 4 }],
      usage: { in: 1000, out: 200, cr: 5000, cw: 100, reasoning: 30 } },
    { role: 'compaction', at: 3, text: '', thinking: 0, tools: [], usage: null, cost: 0, model: null },
    { role: 'assistant', at: 4, text: 'y'.repeat(5000), thinking: 0, model: 'openrouter/z-ai/glm', cost: 0.001, tools: [], usage: { in: 50, out: 10, cr: 0, cw: 0, reasoning: 0 } },
  ];
  const cm = render.contextMd(entries, { session: 'ses_1', cwd: '/w', tier: 'LIGHT (C) | perf 58 | 1M ctx | thinking high', window: 1_000_000, prices: { input: 0.15, output: 0.5, cache_read: 0.01, cache_write: 0.2 } });
  const head = cm.split('\n').slice(0, 6);
  assert.ok(head[0].startsWith('- session | ses_1'));
  assert.strictEqual(head[2], '- model   | LIGHT (C) | perf 58 | 1M ctx | thinking high');
  assert.ok(head[3].startsWith('- context | 50 / 1,000,000 tokens (0.0%) | 4 entries | 3 messages | 2 tool calls'), head[3]);
  assert.ok(head[4].includes('reasoning 30'));
  assert.ok(/total \$0\.003000/.test(head[5]), head[5]);
  assert.ok(cm.includes('## 2 | assistant | '));
  assert.ok(cm.includes('`in 1,000 | out 200 | cache r 5,000 w 100 | reasoning 30 | cost $0.002000 | running $0.002000`'));
  assert.ok(cm.includes('    → bash(command="ls -la") ⇒ ok | 2.0 KB'));
  assert.ok(cm.includes('⇒ error | 4 B'));
  assert.ok(cm.includes('⟨compacted⟩'));
  assert.ok(cm.includes('… [1,000 more chars]'), 'a long message is capped at 4,000 characters');
  assert.ok(!render.contextMd(entries, { session: 's', cwd: '/w', tier: 't', window: null, full: true }).includes('more chars]'), 'full lifts the cap');
}

// ---- tools as TypeScript, the Anthropic wire ----
{
  const body = {
    model: 'claude-haiku-5-5', max_tokens: 100, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    system: [{ type: 'text', text: 'x-anthropic-billing-header: v' }, { type: 'text', text: 'You are Claude.' }],
    tools: [{ name: 'Read', description: 'Reads a file', input_schema: { type: 'object', properties: { file_path: { type: 'string', description: 'abs path' }, limit: { type: 'integer' } }, required: ['file_path'] } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const s = anthropic.summarizeRequest(body);
  assert.deepStrictEqual([s.model, s.effort, s.thinking, s.max_tokens, s.messages, s.tool_names], ['claude-haiku-5-5', 'high', 'adaptive', 100, 1, ['Read']]);
  assert.strictEqual(anthropic.summarizeRequest({ ...body, messages: [] }).variant, s.variant, 'the variant ignores messages');
  assert.notStrictEqual(anthropic.summarizeRequest({ ...body, tools: [] }).variant, s.variant);
  const ts = toolsToTs(body.tools);
  assert.match(ts, /declare function Read\(params: \{/);
  assert.match(ts, /\/\*\* abs path \*\/\n {2}file_path: string;/);
  assert.match(ts, /limit\?: number;/);
  assert.strictEqual(schemaToTs({ type: 'array', items: { enum: ['a', 'b'] } }), 'Array<"a" | "b">');
  assert.strictEqual(schemaToTs({ anyOf: [{ type: 'string' }, { type: 'null' }] }), 'string | null');

  const sse = anthropic.newSse();
  const ev = (o) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
  const stream = ev({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: usage(5, 1, 100, 10) } }) +
    ev({ type: 'content_block_start' }) + ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } });
  anthropic.feedSse(sse, stream.slice(0, 50), 1000);
  anthropic.feedSse(sse, stream.slice(50), 1100);
  assert.deepStrictEqual([sse.model, sse.usage.out, sse.usage.cr, sse.stop, sse.firstAt], ['claude-haiku-5-5', 42, 100, 'end_turn', 1100]);
  assert.strictEqual(anthropic.windowOf('claude-sonnet-4-5'), 200_000);
  assert.strictEqual(anthropic.windowOf('claude-sonnet-4-5', 300_000), 1_000_000, 'a window already exceeded is lifted');
  assert.strictEqual(anthropic.windowOf('claude-opus-5-5'), 1_000_000);
  assert.ok(Math.abs(anthropic.costOf({ in: 1e6, out: 0, cr: 1e6, cw5: 0, cw1: 0 }, 'claude-haiku-5-5') - 1.1) < 1e-9, 'cache reads at a tenth');
  assert.strictEqual(anthropic.wire.isCall('POST', '/v1/messages'), true);
  assert.strictEqual(anthropic.wire.isCall('POST', '/v1/messages/count_tokens'), false);
}

// ---- the OpenAI wire (OpenRouter's Chat Completions) ----
{
  const body = {
    model: 'deepseek/deepseek-v4.1-flash-1017', max_tokens: 4096, reasoning: { effort: 'high' }, stream: true,
    messages: [{ role: 'system', content: 'You are opencode.' }, { role: 'system', content: [{ type: 'text', text: 'Env: linux' }] }, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }],
    tools: [{ type: 'function', function: { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }],
  };
  const s = openai.summarizeRequest(body);
  assert.deepStrictEqual([s.model, s.effort, s.thinking, s.max_tokens, s.messages, s.tool_names], ['deepseek/deepseek-v4.1-flash-1017', 'high', 'on', 4096, 2, ['bash']]);
  assert.deepStrictEqual(s.system, ['You are opencode.', 'Env: linux'], 'the system-role messages, in order');
  assert.deepStrictEqual(s.tools[0], { name: 'bash', description: 'Run a command', input_schema: body.tools[0].function.parameters }, 'function tools as {name, description, input_schema}');
  assert.deepStrictEqual(s.chars, { system: 'You are opencode.\nEnv: linux'.length, tools: JSON.stringify(s.tools).length, messages: 4 });
  assert.match(toolsToTs(s.tools), /declare function bash\(params: \{/);
  assert.strictEqual(openai.summarizeRequest({ ...body, messages: body.messages.slice(0, 2) }).variant, s.variant, 'the variant ignores the conversation');
  const alt = openai.summarizeRequest({ model: 'x/y', reasoning_effort: 'low', max_completion_tokens: 99, messages: [{ role: 'developer', content: 'D' }] });
  assert.deepStrictEqual([alt.effort, alt.thinking, alt.max_tokens, alt.system, alt.messages], ['low', null, 99, ['D'], 0], 'reasoning_effort, max_completion_tokens, developer messages');
  assert.strictEqual(openai.wire.isCall('POST', '/api/v1/chat/completions'), true);
  assert.strictEqual(openai.wire.isCall('GET', '/api/v1/models'), false);

  // The stream: comments and [DONE] skipped, a line split across chunks, usage with OpenRouter's cost on the last chunk.
  const d = (o) => `data: ${JSON.stringify(o)}\n\n`;
  const stream = ': OPENROUTER PROCESSING\n\n'
    + d({ id: 'g', model: 'deepseek/deepseek-v4.1-flash-1017', choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] })
    + d({ id: 'g', choices: [{ index: 0, delta: { reasoning: 'hmm' } }] })
    + d({ id: 'g', choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: 'stop' }] })
    + d({ id: 'g', choices: [], usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280, cost: 0.000321, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens_details: { reasoning_tokens: 30 } } })
    + 'data: [DONE]\n\n';
  const st = openai.newSse();
  const cut = stream.indexOf('hmm') + 1;
  openai.feedSse(st, stream.slice(0, 40), 1000);
  openai.feedSse(st, stream.slice(40, cut), 1100);
  assert.strictEqual(st.firstAt, null, 'an empty first delta and a half line are not a token yet');
  openai.feedSse(st, stream.slice(cut), 1200);
  assert.deepStrictEqual([st.model, st.firstAt, st.stop, st.usage, st.reasoning, st.cost], ['deepseek/deepseek-v4.1-flash-1017', 1200, 'stop', { in: 200, out: 80, cr: 1000, cw5: 0, cw1: 0 }, 30, 0.000321]);
  assert.strictEqual(capture.ctxOf(st.usage), 1200, 'in + cache = the prompt');
  assert.strictEqual(openai.wire.cost(st.usage, st.model), null, 'no list prices: only a reported cost');
  const j = openai.feedJson(openai.newSse(), { model: 'm', choices: [{ finish_reason: 'length', message: { content: 'x' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
  assert.deepStrictEqual([j.model, j.stop, j.usage.in, j.usage.out, j.cost, j.firstAt], ['m', 'length', 5, 2, null, null]);
  const e = openai.feedSse(openai.newSse(), d({ error: { code: 429, message: 'rate limited' } }), 1);
  assert.strictEqual(e.error, '429');
}

// ---- helper calls by prompt, and what a session adds to a proxied call ----
{
  assert.strictEqual(capture.helperOf(['You are a title generator. You output ONLY a thread title.']), 'title');
  assert.strictEqual(capture.helperOf(['You are an anchored context summarization assistant.']), 'compaction');
  assert.strictEqual(capture.helperOf(['You are opencode.']), null);
  const sum = { system: ['You are opencode.'] };
  assert.deepStrictEqual(capture.annotate(sum, { agent: 'plan', prompt_mode: 'override' }), { system: ['You are opencode.'], agent: 'plan', prompt_mode: 'override' });
  assert.deepStrictEqual(capture.annotate({ system: ['You are a title generator.'] }, { agent: 'plan', prompt_mode: 'override' }), { system: ['You are a title generator.'], agent: 'title', prompt_mode: 'default' }, 'a helper keeps its own prompt');
  assert.deepStrictEqual(capture.annotate(sum, null), { system: ['You are opencode.'], agent: null, prompt_mode: null });
}

// ---- the proxy route table ----
assert.deepStrictEqual(proxy.route('/cf/s1/anthropic/v1/messages'), { id: 's1', upstream: 'anthropic', rest: '/v1/messages' });
assert.deepStrictEqual(proxy.route('/cf/s1/v1/messages'), { id: 's1', upstream: 'anthropic', rest: '/v1/messages' }, 'no upstream segment: the default (sessions started before the table)');
assert.deepStrictEqual(proxy.route('/cf/s1/openrouter/api/v1/chat/completions'), { id: 's1', upstream: 'openrouter', rest: '/api/v1/chat/completions' });
assert.strictEqual(proxy.route('/api/x'), null);
assert.deepStrictEqual(Object.keys(proxy.UPSTREAMS), ['anthropic', 'openrouter']);
assert.strictEqual(proxy.UPSTREAMS.openrouter.wire.name, 'openai');
assert.strictEqual(proxy.UPSTREAMS.anthropic.wire.name, 'anthropic');
{
  const saved = process.env.TERMHUB_CF_OPENROUTER_UPSTREAM;
  delete process.env.TERMHUB_CF_OPENROUTER_UPSTREAM;
  assert.strictEqual(proxy.UPSTREAMS.openrouter.base().href, 'https://openrouter.ai/');
  process.env.TERMHUB_CF_OPENROUTER_UPSTREAM = 'http://127.0.0.1:9/cf/x/openrouter';
  assert.strictEqual(proxy.UPSTREAMS.openrouter.base().href, 'https://openrouter.ai/', 'never a loop through /cf/');
  if (saved === undefined) delete process.env.TERMHUB_CF_OPENROUTER_UPSTREAM; else process.env.TERMHUB_CF_OPENROUTER_UPSTREAM = saved;
}
assert.strictEqual(proxy.modelFor(proxy.UPSTREAMS.openrouter, 'deepseek/x'), 'openrouter/deepseek/x', 'opencode\'s provider/model form');
assert.strictEqual(proxy.modelFor(proxy.UPSTREAMS.openrouter, 'openrouter/deepseek/x'), 'openrouter/deepseek/x');
assert.strictEqual(proxy.modelFor(proxy.UPSTREAMS.anthropic, 'claude-haiku-5-5'), 'claude-haiku-5-5');

// ---- capture + proxy, end to end against a fake upstream ----
(async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, ae: req.headers['accept-encoding'], body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: usage(7, 1, 50, 0) } })}\n\n`);
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta' })}\n\n`);
        res.end(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 9 }, delta: { stop_reason: 'end_turn' } })}\n\n`);
      }, 20);
    });
  });
  const ctxOf = { sOr: { agent: null, prompt_mode: 'append' } };
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  process.env.TERMHUB_CF_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (!proxy.handleProxy(req, res, u.pathname, u.search, (id) => (id === 'sLive' || id === 'sOr' ? ctxOf[id] || {} : null))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  capture.setPort(srv.address().port);
  assert.strictEqual(capture.baseUrlFor('sLive'), `http://127.0.0.1:${srv.address().port}/cf/sLive`);
  assert.strictEqual(capture.proxyUrlFor('sLive', 'anthropic'), `http://127.0.0.1:${srv.address().port}/cf/sLive/anthropic`);
  assert.strictEqual(capture.baseUrlFor('../etc'), null, 'ids are checked');

  const body = JSON.stringify({ model: 'claude-haiku-5-5', system: 'SYS', tools: [{ name: 'Bash', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'hi' }] });
  const call = (base) => fetch(`${base}/v1/messages?beta=true`, { method: 'POST', headers: { authorization: 'Bearer T', 'content-type': 'application/json', 'accept-encoding': 'gzip' }, body }).then((r) => r.text());
  const text = await call(capture.proxyUrlFor('sLive', 'anthropic'));
  assert.match(text, /message_delta/, 'the reply streams through unchanged');
  assert.strictEqual(seen[0].url, '/v1/messages?beta=true', 'the /cf/<id>/anthropic prefix is stripped');
  assert.strictEqual(seen[0].auth, 'Bearer T', 'auth goes through');
  assert.strictEqual(seen[0].ae, undefined, 'accept-encoding is dropped so the reply is readable');
  assert.strictEqual(seen[0].body, body, 'the body goes through byte for byte');
  await call(capture.baseUrlFor('sLive')); // the old address (no upstream segment) still works
  assert.strictEqual(seen[1].url, '/v1/messages?beta=true');
  await call(capture.baseUrlFor('sLive').replace('sLive', 'sOther')); // forwarded, not recorded

  const view = capture.captureView('sLive');
  assert.strictEqual(view.count, 2);
  assert.strictEqual(capture.captureView('sOther'), null, 'an unknown id is forwarded but not recorded');
  const r = view.requests[0];
  assert.deepStrictEqual([r.status, r.model, r.usage.out, r.context, r.stop], [200, 'claude-haiku-5-5', 9, 57, 'end_turn']);
  assert.ok(r.ttft_ms != null && r.ms >= r.ttft_ms);
  assert.ok(r.cost_usd > 0);
  const d = capture.variantDetail('sLive', view.main);
  assert.strictEqual(d.system, 'SYS');
  assert.match(d.tools_ts, /declare function Bash/);

  // OpenRouter (opencode's provider pointed at /cf/<id>/openrouter/api/v1): the same proxy, the OpenAI wire.
  const orSeen = [];
  const orUp = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      orSeen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': OPENROUTER PROCESSING\n\n');
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', choices: [{ delta: { content: 'He' } }] })}\n\ndata: {"choices":[{"delta":{"content":"llo"},`);
        setTimeout(() => res.end(`"finish_reason":"stop"}]}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 300, completion_tokens: 40, cost: 0.0042, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 10 } } })}\n\ndata: [DONE]\n\n`), 250);
      }, 20);
    });
  });
  await new Promise((r) => orUp.listen(0, '127.0.0.1', r));
  process.env.TERMHUB_CF_OPENROUTER_UPSTREAM = `http://127.0.0.1:${orUp.address().port}`;
  const SECRET = 'sk-or-v1-SECRET-never-stored';
  const orBody = JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', stream: true, reasoning: { effort: 'high' }, max_tokens: 4096,
    messages: [{ role: 'system', content: 'You are opencode.' }, { role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { filePath: { type: 'string' } } } } }] });
  const orText = await fetch(`${capture.proxyUrlFor('sOr', 'openrouter')}/api/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: orBody }).then((x) => x.text());
  assert.match(orText, /\[DONE\]/, 'the reply streams through unchanged');
  assert.deepStrictEqual([orSeen[0].url, orSeen[0].auth, orSeen[0].body], ['/api/v1/chat/completions', `Bearer ${SECRET}`, orBody], 'path, Authorization and body reach OpenRouter as sent');
  const orView = capture.captureView('sOr');
  const or = orView.requests[0];
  assert.deepStrictEqual([or.status, or.model, or.effort, or.max_tokens, or.usage, or.context, or.cost_usd, or.cost_is, or.stop], [200, 'openrouter/deepseek/deepseek-v4.1-flash-1017', 'high', 4096, { in: 200, out: 40, cache_read: 100, cache_write: 0, reasoning: 10 }, 300, 0.0042, 'reported', 'stop']);
  assert.ok(or.ttft_ms != null && or.tps > 0, 'time to first token and tokens/s');
  assert.deepStrictEqual(orView.reported, { cost_usd: 0.0042, calls: 1 }, 'the provider-reported cost is kept as a running total');
  const cf = require('../lib/coreFour/index.ts');
  const own = { harness: 'opencode', totals: { cost_usd: 0.0006 } };
  assert.deepStrictEqual(cf.withReportedCost(own, orView).totals, { cost_usd: 0.0042, cost_harness_usd: 0.0006, cost_is: 'reported by the provider (1 call)' }, 'opencode\'s own price loses to the reported one');
  assert.strictEqual(cf.withReportedCost({ harness: 'claude', totals: { cost_usd: 1 } }, orView).totals.cost_usd, 1, 'a Claude session keeps its list-price figure');
  const orMain = capture.variantDetail('sOr', orView.main);
  assert.deepStrictEqual([orMain.system, orMain.tool_names, orMain.prompt_mode], ['You are opencode.', ['read'], 'append'], 'the exact prompt and tools, the prompt mode from the session');
  // The key went to OpenRouter and nowhere else: not in the capture, in memory or on disk.
  assert.ok(!JSON.stringify(orView).includes(SECRET) && !JSON.stringify(orMain).includes(SECRET));
  await new Promise((r2) => setTimeout(r2, 1700));
  assert.ok(!fs.readFileSync(path.join(tmp, 'core-four', 'sOr.json'), 'utf8').includes(SECRET), 'no Authorization in the capture file');
  assert.ok(!fs.readFileSync(path.join(tmp, 'core-four', 'sOr.json'), 'utf8').includes('authorization'));
  orUp.close();
  const orDown = await fetch(`${capture.proxyUrlFor('sOr', 'openrouter')}/api/v1/chat/completions`, { method: 'POST', body: '{}' });
  assert.strictEqual(orDown.status, 502);
  assert.strictEqual((await orDown.json()).error.code, 502, 'the OpenAI error shape');

  // Helper calls never count as the main agent, even with more tools.
  capture.record('sHelp', { variant: 'v1', model: 'm', agent: 'title', system: ['T'], tools: [{ name: 'a' }, { name: 'b' }], tool_names: ['a', 'b'], chars: { system: 1 } });
  capture.record('sHelp', { variant: 'v2', model: 'm', agent: 'build', system: ['B'], tools: [{ name: 'a' }], tool_names: ['a'], chars: { system: 1 } });
  assert.strictEqual(capture.captureView('sHelp').main, 'v2');

  // Saved to disk, so a finished session can still be read.
  await new Promise((r2) => setTimeout(r2, 1700));
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'core-four', 'sLive.json'), 'utf8'));
  assert.strictEqual(saved.variants[0].system[0], 'SYS');

  // Upstream down: a 502 in the API's error shape, so the CLI retries.
  upstream.close();
  process.env.TERMHUB_CF_UPSTREAM = 'http://127.0.0.1:1';
  const down = await fetch(`${capture.proxyUrlFor('sLive', 'anthropic')}/v1/messages`, { method: 'POST', body: '{}' });
  assert.strictEqual(down.status, 502);
  assert.strictEqual((await down.json()).type, 'error');

  process.env.TERMHUB_CORE_FOUR = 'off';
  assert.strictEqual(capture.baseUrlFor('sLive'), null, 'the off switch stops injection');
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourCore ok');
})().catch((e) => { console.error(e); process.exit(1); });
