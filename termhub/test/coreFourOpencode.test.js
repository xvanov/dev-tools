'use strict';

// lib/coreFourOpencode.ts: the view from opencode's session + messages, the plugin record, the
// steer, the model stack, and the plugin itself (opencode/jarvis-core-four.js) against a fake sessiond.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-oc-test-'));
process.env.TERMHUB_DATA_DIR = tmp;
const O = require('../lib/coreFourOpencode.ts');

// ---- the view ----
{
  const session = { model: { providerID: 'opencode-go', id: 'deepseek-v4-pro', variant: 'high' }, agent: 'build', cost: 0.0123, tokens: { input: 1000, output: 50, reasoning: 10, cache: { read: 4000, write: 0 } } };
  const messages = [
    { info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'hi' }] },
    { info: { role: 'assistant', providerID: 'opencode', modelID: 'big-pickle', agent: 'build', time: { created: 2 }, cost: 0.01, tokens: { input: 900, output: 40, reasoning: 5, cache: { read: 4000, write: 100 } } },
      parts: [{ type: 'text', text: 'Looking   now' }, { type: 'tool', tool: 'bash', state: { status: 'completed' } }, { type: 'tool', tool: 'read', state: { status: 'error' } }] },
    { info: { role: 'user', time: { created: 3 } }, parts: [{ type: 'compaction', auto: true }] },
  ];
  const v = O.viewFrom(session, messages, 1_000_000);
  assert.strictEqual(v.model, 'opencode-go/deepseek-v4-pro', 'model = what the next call uses');
  assert.strictEqual(v.last_model, 'opencode/big-pickle', 'last_model = what answered');
  assert.strictEqual(v.variant, 'high');
  assert.deepStrictEqual(v.context, { tokens: 5000, window: 1_000_000, pct: 0.5 });
  assert.deepStrictEqual([v.totals.in, v.totals.out, v.totals.cache_read, v.totals.cost_usd], [1000, 60, 4000, 0.0123]);
  assert.deepStrictEqual(v.tools, { bash: 1, read: 1 });
  assert.strictEqual(v.tool_errors, 1);
  assert.strictEqual(v.compactions.length, 1);
  assert.strictEqual(v.turns[0].text, 'Looking now');
}

// ---- the plugin record ----
{
  const tools = [{ name: 'bash', description: 'Run', input_schema: { type: 'object' } }, { name: 'read', description: 'Read', input_schema: { type: 'object' } }];
  const r = O.summarizeRecord({ provider: 'opencode', model: 'big-pickle', agent: 'build', variant: 'high', system: ['You are opencode.', 'More.'], disabled_tools: ['bash'] }, tools);
  assert.deepStrictEqual([r.model, r.agent, r.effort, r.tool_names], ['opencode/big-pickle', 'build', 'high', ['read']], 'a tool switched off was not offered');
  assert.strictEqual(r.chars.system, 'You are opencode.\nMore.'.length);
  assert.notStrictEqual(O.summarizeRecord({ agent: 'title', system: ['You are opencode.', 'More.'] }, tools).variant, r.variant, 'agents are separate variants');
}

// ---- the steer ----
{
  let r = O.parseSteer({ model: 'opencode-go/glm-5.3', variant: 'high', tools: { bash: false } }, null);
  assert.deepStrictEqual(r.steer, { model: 'opencode-go/glm-5.3', variant: 'high', tools: { bash: false } });
  r = O.parseSteer({ variant: null, appendPrompt: 'be brief' }, r.steer);
  assert.deepStrictEqual(r.steer, { model: 'opencode-go/glm-5.3', tools: { bash: false }, appendPrompt: 'be brief' }, 'null clears one field, the rest stay');
  assert.deepStrictEqual(O.parseSteer({ clear: true }, r.steer).steer, {});
  assert.ok(O.parseSteer({ model: 'no-slash' }, null).error);
  assert.ok(O.parseSteer({ tools: { 'a;b': false } }, null).error);
  assert.ok(O.parseSteer({ agent: '../x' }, null).error);
}

// ---- the model stack ----
{
  const st = O.loadStack();
  assert.ok(st.tiers.length >= 5, 'the repo stack loads');
  assert.ok(st.tiers.every((t) => t.harness === 'claude' || t.harness === 'opencode'));
  fs.writeFileSync(path.join(tmp, 'model-stack.json'), JSON.stringify({ tiers: [{ alias: 'a', harness: 'opencode', model: 'opencode/big-pickle', perf: 50 }, { alias: 'b', harness: 'opencode', model: 'noslash' }, { alias: 'c', harness: 'pi', model: 'x/y' }] }));
  const mine = O.loadStack();
  assert.strictEqual(mine.file, path.join(tmp, 'model-stack.json'), 'the per-machine file wins');
  assert.deepStrictEqual(mine.tiers.map((t) => t.alias), ['a']);
  assert.strictEqual(mine.skipped.length, 2, 'bad rows are dropped with a reason');
}

// ---- the plugin, against a fake sessiond ----
(async () => {
  const got = [];
  const steer = { model: 'opencode/big-pickle', variant: 'max', agent: 'plan', appendPrompt: 'Say MANGO.', tools: { bash: false } };
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      if (req.url === '/cf/sX/_steer') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(steer)); }
      if (req.url === '/cf/sX/_record') got.push(JSON.parse(b));
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.JARVIS_CF_URL = `http://127.0.0.1:${srv.address().port}/cf/sX`;
  const { pathToFileURL } = require('url');
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js')).href + '?t=' + Date.now());
  const hooks = await mod.JarvisCoreFour();
  const msg = { model: { providerID: 'opencode', modelID: 'deepseek' }, agent: 'build', system: 'Existing.', tools: { read: true } };
  await hooks['chat.message']({}, { message: msg, parts: [] });
  assert.deepStrictEqual(msg.model, { providerID: 'opencode', modelID: 'big-pickle' });
  assert.deepStrictEqual([msg.variant, msg.agent, msg.system], ['max', 'plan', 'Existing.\n\nSay MANGO.']);
  assert.deepStrictEqual(msg.tools, { read: true, bash: false });
  await hooks['experimental.chat.system.transform']({ sessionID: 'ses1', model: { id: 'big-pickle' } }, { system: ['SYS'] });
  await hooks['chat.params']({ sessionID: 'ses1', agent: 'plan', model: { providerID: 'opencode', id: 'big-pickle' }, message: msg }, { options: { reasoningEffort: 'max' }, maxOutputTokens: 100 });
  for (let i = 0; i < 50 && !got.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(got.length, 1);
  assert.deepStrictEqual([got[0].agent, got[0].model, got[0].system, got[0].disabled_tools, got[0].effort], ['plan', 'big-pickle', ['SYS'], ['bash'], 'max']);
  // A sessiond that is down never breaks the agent.
  srv.close();
  const msg2 = { model: { providerID: 'a', modelID: 'b' } };
  await hooks['chat.message']({}, { message: msg2, parts: [] });
  assert.deepStrictEqual(msg2.model, { providerID: 'a', modelID: 'b' }, 'no steer, nothing changed');
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourOpencode ok');
})().catch((e) => { console.error(e); process.exit(1); });
