'use strict';

// lib/coreFour.ts: the transcript tally, the capture proxy (against a fake upstream), tools as TypeScript.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-test-'));
process.env.TERMHUB_DATA_DIR = tmp;
delete process.env.TERMHUB_CORE_FOUR;
const C = require('../lib/coreFour.ts');

const J = (o) => JSON.stringify(o) + '\n';
const usage = (i, o, cr, cw) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
const asst = (id, u, content, model = 'claude-opus-5-5') => J({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { id, model, usage: u, content } });

// ---- transcript tally ----
{
  const t = C.newTally('x');
  const text =
    asst('m1', usage(10, 5, 1000, 0), [{ type: 'text', text: 'Hello   there' }]) +
    asst('m1', usage(10, 50, 1000, 0), [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }]) + // same reply, later block: last usage wins
    J({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true }] } }) +
    J({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-01T10:01:00Z', compactMetadata: { trigger: 'auto', preTokens: 900, postTokens: 100 } }) +
    asst('m2', usage(3, 7, 200, 40), [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: {} }]);
  // Fed in two pieces split mid-line: the half line waits.
  const cut = 137;
  C.feedTally(t, text.slice(0, cut));
  C.feedTally(t, text.slice(cut));
  const v = C.tallyView(t);
  assert.deepStrictEqual(v.totals.messages, 2, 'a reply id counts once');
  assert.deepStrictEqual([v.totals.in, v.totals.out, v.totals.cache_read, v.totals.cache_write], [13, 57, 1200, 40]);
  assert.strictEqual(v.context.tokens, 3 + 200 + 40, 'context = newest reply input + cache');
  assert.strictEqual(v.context.window, 1_000_000, 'Claude 5 family has a 1M window');
  assert.strictEqual(v.compactions.length, 1);
  assert.deepStrictEqual(v.compactions[0], { at: '2026-12-01T10:01:00Z', trigger: 'auto', pre: 900, post: 100 });
  assert.deepStrictEqual(v.tools, { Bash: 2 });
  assert.strictEqual(v.tool_errors, 1);
  assert.strictEqual(v.turns.length, 2);
  assert.strictEqual(v.turns[0].text, 'Hello there');
  assert.deepStrictEqual(v.turns[0].tools, ['Bash']);
  assert.strictEqual(v.model, 'claude-opus-5-5');
  assert.ok(v.totals.cost_usd > 0);
}
{
  // readTally: incremental, restarts when the file shrinks.
  const f = path.join(tmp, 't.jsonl');
  fs.writeFileSync(f, asst('a', usage(1, 1, 0, 0), []));
  let t = C.readTally(null, f);
  assert.strictEqual(C.tallyView(t).totals.messages, 1);
  fs.appendFileSync(f, asst('b', usage(1, 1, 0, 0), []) + '{"half":');
  t = C.readTally(t, f);
  assert.strictEqual(C.tallyView(t).totals.messages, 2, 'the half-written line is not read yet');
  fs.writeFileSync(f, asst('c', usage(1, 1, 0, 0), []));
  t = C.readTally(t, f);
  assert.strictEqual(C.tallyView(t).totals.messages, 1, 'a shorter file starts over');
}
assert.strictEqual(C.windowOf('claude-sonnet-4-5'), 200_000);
assert.strictEqual(C.windowOf('claude-sonnet-4-5', 300_000), 1_000_000, 'a window already exceeded is lifted');

// ---- request summary and SSE ----
{
  const body = {
    model: 'claude-haiku-5-5', max_tokens: 100, thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
    system: [{ type: 'text', text: 'x-anthropic-billing-header: v' }, { type: 'text', text: 'You are Claude.' }],
    tools: [{ name: 'Read', description: 'Reads a file', input_schema: { type: 'object', properties: { file_path: { type: 'string', description: 'abs path' }, limit: { type: 'integer' } }, required: ['file_path'] } }],
    messages: [{ role: 'user', content: 'hi' }],
  };
  const s = C.summarizeRequest(body);
  assert.deepStrictEqual([s.model, s.effort, s.thinking, s.messages, s.tool_names], ['claude-haiku-5-5', 'high', 'adaptive', 1, ['Read']]);
  assert.strictEqual(C.summarizeRequest({ ...body, messages: [] }).variant, s.variant, 'the variant ignores messages');
  assert.notStrictEqual(C.summarizeRequest({ ...body, tools: [] }).variant, s.variant);
  const ts = C.toolsToTs(body.tools);
  assert.match(ts, /declare function Read\(params: \{/);
  assert.match(ts, /\/\*\* abs path \*\/\n {2}file_path: string;/);
  assert.match(ts, /limit\?: number;/);
  assert.strictEqual(C.schemaToTs({ type: 'array', items: { enum: ['a', 'b'] } }), 'Array<"a" | "b">');
  assert.strictEqual(C.schemaToTs({ anyOf: [{ type: 'string' }, { type: 'null' }] }), 'string | null');
}
{
  const sse = C.newSse();
  const ev = (o) => `event: x\ndata: ${JSON.stringify(o)}\n\n`;
  const stream = ev({ type: 'message_start', message: { model: 'claude-haiku-5-5', usage: usage(5, 1, 100, 10) } }) +
    ev({ type: 'content_block_start' }) + ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } });
  C.feedSse(sse, stream.slice(0, 50), 1000);
  C.feedSse(sse, stream.slice(50), 1100);
  assert.deepStrictEqual([sse.model, sse.usage.out, sse.usage.cr, sse.stop, sse.firstAt], ['claude-haiku-5-5', 42, 100, 'end_turn', 1100]);
}

// ---- control: restart with changed flags, same conversation ----
{
  const R = (cmd, ch, f = '/d/u.append.md') => C.relaunchCommand(cmd, 'u-1', ch, f);
  assert.strictEqual(R('claude --session-id u-1 --dangerously-skip-permissions', { model: 'opus', effort: 'high' }),
    'claude --resume u-1 --model opus --effort high --dangerously-skip-permissions');
  // Build-style command: other flags kept, the first-message prompt dropped, the changed flag replaced.
  const build = 'claude --dangerously-skip-permissions --model claude-sonnet-5-5 --strict-mcp-config --effort medium --mcp-config /a/b.json --settings "/x y/s.json" --session-id u-1 "Read /p/PROMPT.md for your full instructions."';
  const out = R(build, { model: 'haiku' });
  assert.match(out, /^claude --resume u-1 /);
  assert.match(out, /--strict-mcp-config/);
  assert.match(out, /--mcp-config \/a\/b\.json/);
  assert.match(out, /--settings "\/x y\/s\.json"/);
  assert.match(out, /--model haiku --effort medium/);
  assert.doesNotMatch(out, /PROMPT\.md|--session-id|sonnet/);
  // A changed appended prompt goes by file and turns the prompt snapshot off, or resume would reuse the old one.
  assert.strictEqual(R('claude --permission-mode dontAsk', { appendPrompt: 'be brief', tools: 'Bash,Read', disallowedTools: ['Bash(rm:*)', 'WebFetch'] }),
    'claude --resume u-1 --permission-mode dontAsk --append-system-prompt-file "/d/u.append.md" --system-prompt-snapshot off --tools "Bash,Read" --disallowedTools "Bash(rm:*),WebFetch"');
  assert.strictEqual(R('claude --append-system-prompt-file "/f.md" --system-prompt-snapshot off', { effort: 'low' }),
    'claude --resume u-1 --effort low --append-system-prompt-file "/f.md" --system-prompt-snapshot off --dangerously-skip-permissions');
  assert.strictEqual(R('claude --dangerously-skip-permissions && echo done', { permissionMode: 'plan' }), 'claude --resume u-1 --permission-mode plan && echo done');
  assert.ok(C.parseRelaunch({ model: 'x;rm -rf' }).error);
  assert.ok(C.parseRelaunch({}).error, 'nothing to change');
  assert.deepStrictEqual(C.parseRelaunch({ restart: true }).change, {});
  assert.ok(C.parseRelaunch({ tools: 'Bash;id' }).error);
  assert.deepStrictEqual(C.parseRelaunch({ effort: 'max', disallowedTools: 'Bash, Edit' }).change, { effort: 'max', disallowedTools: ['Bash', 'Edit'] });
}

// ---- the proxy, end to end against a fake upstream ----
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
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  process.env.TERMHUB_CF_UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (!C.handleProxy(req, res, u.pathname, u.search, (id) => id === 'sLive')) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  C.setPort(proxy.address().port);
  assert.strictEqual(C.baseUrlFor('sLive'), `http://127.0.0.1:${proxy.address().port}/cf/sLive`);
  assert.strictEqual(C.baseUrlFor('../etc'), null, 'ids are checked');

  const body = JSON.stringify({ model: 'claude-haiku-5-5', system: 'SYS', tools: [{ name: 'Bash', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'hi' }] });
  const call = (id) => fetch(`${C.baseUrlFor('sLive').replace('sLive', id)}/v1/messages?beta=true`, { method: 'POST', headers: { authorization: 'Bearer T', 'content-type': 'application/json', 'accept-encoding': 'gzip' }, body }).then((r) => r.text());
  const text = await call('sLive');
  assert.match(text, /message_delta/, 'the reply streams through unchanged');
  assert.strictEqual(seen[0].url, '/v1/messages?beta=true', 'the /cf/<id> prefix is stripped');
  assert.strictEqual(seen[0].auth, 'Bearer T', 'auth goes through');
  assert.strictEqual(seen[0].ae, undefined, 'accept-encoding is dropped so the reply is readable');
  assert.strictEqual(seen[0].body, body, 'the body goes through byte for byte');
  await call('sOther'); // forwarded, not recorded

  const view = C.captureView('sLive');
  assert.strictEqual(view.count, 1);
  assert.strictEqual(C.captureView('sOther'), null, 'an unknown id is forwarded but not recorded');
  const r = view.requests[0];
  assert.deepStrictEqual([r.status, r.model, r.usage.out, r.context, r.stop], [200, 'claude-haiku-5-5', 9, 57, 'end_turn']);
  assert.ok(r.ttft_ms != null && r.ms >= r.ttft_ms);
  const d = C.variantDetail('sLive', view.main);
  assert.strictEqual(d.system, 'SYS');
  assert.match(d.tools_ts, /declare function Bash/);

  // Saved to disk, so a finished session can still be read.
  await new Promise((r2) => setTimeout(r2, 1700));
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'core-four', 'sLive.json'), 'utf8'));
  assert.strictEqual(saved.variants[0].system[0], 'SYS');

  // Upstream down: a 502 in the API's error shape, so the CLI retries.
  upstream.close();
  process.env.TERMHUB_CF_UPSTREAM = 'http://127.0.0.1:1';
  const down = await fetch(`${C.baseUrlFor('sLive')}/v1/messages`, { method: 'POST', body: '{}' });
  assert.strictEqual(down.status, 502);
  assert.strictEqual((await down.json()).type, 'error');

  process.env.TERMHUB_CORE_FOUR = 'off';
  assert.strictEqual(C.baseUrlFor('sLive'), null, 'the off switch stops injection');
  proxy.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFour ok');
})().catch((e) => { console.error(e); process.exit(1); });
