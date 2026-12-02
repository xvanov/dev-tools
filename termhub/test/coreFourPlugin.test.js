'use strict';

// The opencode plugin (opencode/jarvis-core-four.js) against a fake sessiond: the steer (model, effort, agent,
// appended prompt, tools), an own system prompt, the output cap, helper calls untouched, the record it sends,
// the core_four tool, and a sessiond that is down.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-plugin-test-'));
const PLUGIN = pathToFileURL(path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js')).href;

/** A fake sessiond serving one session's _steer, _record and _dump. */
async function fakeSessiond(id, steer) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === `/cf/${id}/_steer`) return res.end(JSON.stringify(steer));
      if (req.url.startsWith(`/cf/${id}/_dump`)) return res.end(JSON.stringify({ files: { 'context.md': 'C', 'model.md': 'M', 'system-prompt.md': 'S', 'tools.md': 'T' } }));
      if (req.url === `/cf/${id}/_record`) got.push(JSON.parse(b));
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.JARVIS_CF_URL = `http://127.0.0.1:${srv.address().port}/cf/${id}`;
  const mod = await import(`${PLUGIN}?t=${Date.now()}${id}`);
  return { srv, got, hooks: await mod.JarvisCoreFour() };
}
const waitFor = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

(async () => {
  // ---- the steer on each new message, and the record of each call ----
  {
    // `effort` is the Change's name; the plugin sets opencode's message variant from it.
    const { srv, got, hooks } = await fakeSessiond('sX', { model: 'opencode/big-pickle', effort: 'max', agent: 'plan', appendPrompt: 'Say MANGO.', tools: { bash: false } });
    const msg = { model: { providerID: 'opencode', modelID: 'deepseek' }, agent: 'build', system: 'Existing.', tools: { read: true } };
    await hooks['chat.message']({}, { message: msg, parts: [] });
    assert.deepStrictEqual(msg.model, { providerID: 'opencode', modelID: 'big-pickle' });
    assert.deepStrictEqual([msg.variant, msg.agent, msg.system], ['max', 'plan', 'Existing.\n\nSay MANGO.']);
    assert.deepStrictEqual(msg.tools, { read: true, bash: false });
    await hooks['experimental.chat.system.transform']({ sessionID: 'ses1', model: { id: 'big-pickle' } }, { system: ['SYS'] });
    await hooks['chat.params']({ sessionID: 'ses1', agent: 'plan', model: { providerID: 'opencode', id: 'big-pickle' }, message: msg }, { options: { reasoningEffort: 'max' }, maxOutputTokens: 100 });
    await waitFor(() => got.length);
    assert.strictEqual(got.length, 1);
    assert.deepStrictEqual([got[0].agent, got[0].model, got[0].system, got[0].disabled_tools, got[0].effort, got[0].prompt_mode], ['plan', 'big-pickle', ['SYS'], ['bash'], 'max', 'append']);
    // A sessiond that is down never breaks the agent.
    srv.close();
    const msg2 = { model: { providerID: 'a', modelID: 'b' } };
    await hooks['chat.message']({}, { message: msg2, parts: [] });
    assert.deepStrictEqual(msg2.model, { providerID: 'a', modelID: 'b' }, 'no steer, nothing changed');
  }
  {
    // A steer from a sessiond before the Change (D37) says `variant`.
    const { srv, hooks } = await fakeSessiond('sV', { variant: 'low' });
    const msg = {};
    await hooks['chat.message']({}, { message: msg, parts: [] });
    assert.strictEqual(msg.variant, 'low');
    srv.close();
  }

  // ---- own prompt, output cap, helpers untouched, core_four tool ----
  {
    const { srv, got, hooks } = await fakeSessiond('sY', { systemPrompt: 'You are a parrot.', appendPrompt: 'Say PINEAPPLE.', maxTokens: 1234 });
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
    await waitFor(() => got.length >= 2);
    assert.deepStrictEqual(got.map((g) => [g.agent, g.prompt_mode, g.max_tokens]), [['title', 'default', 1234], ['build', 'override', 1234]]);

    assert.ok(hooks.tool && hooks.tool.core_four, 'the core_four tool is registered');
    const dir = path.join(tmp, 'work');
    const res = await hooks.tool.core_four.execute({ output_dir: 'out/four' }, { directory: dir, sessionID: 's' });
    assert.deepStrictEqual(res.split('\n').map((f) => path.basename(f)), ['context.md', 'model.md', 'system-prompt.md', 'tools.md']);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'out', 'four', 'tools.md'), 'utf8'), 'T', 'relative to the session directory');
    srv.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourPlugin ok');
})().catch((e) => { console.error(e); process.exit(1); });
