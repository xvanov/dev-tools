'use strict';

// The opencode plugin (opencode/jarvis-core-four.js) against a fake sessiond: the steer (model, effort, agent,
// appended prompt, tools), an own system prompt, the output cap, helper calls untouched, the record it sends
// (none for a provider the proxy captures), no tool of its own (core_four is MCP now), and a sessiond that is down.

const assert = require('assert');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');

const PLUGIN = pathToFileURL(path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js')).href;

/** A fake sessiond serving one session's _steer and _record. */
async function fakeSessiond(id, steer, proxied = '') {
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === `/cf/${id}/_steer`) return res.end(JSON.stringify(steer));
      if (req.url === `/cf/${id}/_record`) got.push(JSON.parse(b));
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.JARVIS_CF_URL = `http://127.0.0.1:${srv.address().port}/cf/${id}`;
  process.env.JARVIS_PROXIED = proxied;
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
    // Two reports sent without waiting for each other: they arrive in either order.
    assert.deepStrictEqual(got.map((g) => [g.agent, g.prompt_mode, g.max_tokens]).sort(), [['build', 'override', 1234], ['title', 'default', 1234]]);

    assert.strictEqual(hooks.tool, undefined, 'no tool of its own: core_four is served over MCP');
    srv.close();
  }

  // ---- effort reaches the request through opencode's own variant options (main agent only) ----
  {
    const { srv, hooks } = await fakeSessiond('sE', { effort: 'max' });
    const variants = { low: { reasoning: { effort: 'low' } }, max: { reasoning: { effort: 'max' } } };
    const main = { options: { usage: { include: true } }, maxOutputTokens: 32000 };
    await hooks['chat.params']({ sessionID: 'e', agent: 'build', model: { providerID: 'openrouter', id: 'x', variants }, message: {} }, main);
    assert.deepStrictEqual(main.options, { usage: { include: true }, reasoning: { effort: 'max' } });
    const title = { options: { reasoning: { effort: 'low' } }, maxOutputTokens: 32000 };
    await hooks['chat.params']({ sessionID: 'e', agent: 'title', model: { providerID: 'openrouter', id: 'x', variants }, message: {} }, title);
    assert.deepStrictEqual(title.options, { reasoning: { effort: 'low' } }, 'a helper call keeps its own effort');
    const none = { options: {}, maxOutputTokens: 1 };
    await hooks['chat.params']({ sessionID: 'e', agent: 'build', model: { providerID: 'p', id: 'y', variants: { low: {} } }, message: {} }, none);
    assert.deepStrictEqual(none.options, {}, 'a model without that variant is left alone');
    srv.close();
  }

  // ---- a provider the proxy captures: steered and capped, but no second record ----
  {
    const { srv, got, hooks } = await fakeSessiond('sP', { systemPrompt: 'Own.', maxTokens: 500 }, 'openrouter');
    const sys = { system: ['You are opencode.'] };
    await hooks['experimental.chat.system.transform']({ sessionID: 'p' }, sys);
    assert.deepStrictEqual(sys.system, ['Own.'], 'the own prompt still applies (the proxy then sees it as sent)');
    const out = { options: {}, maxOutputTokens: 32000 };
    await hooks['chat.params']({ sessionID: 'p', agent: 'build', model: { providerID: 'openrouter', id: 'deepseek/x' }, message: {} }, out);
    assert.strictEqual(out.maxOutputTokens, 500, 'the output cap still applies');
    await hooks['experimental.chat.system.transform']({ sessionID: 'p' }, { system: ['You are opencode.'] });
    await hooks['chat.params']({ sessionID: 'p', agent: 'build', model: { providerID: 'opencode', id: 'big-pickle' }, message: {} }, { options: {} });
    await waitFor(() => got.length);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepStrictEqual(got.map((g) => g.provider), ['opencode'], 'only the provider the proxy does not see is recorded here');
    srv.close();
  }

  console.log('coreFourPlugin ok');
})().catch((e) => { console.error(e); process.exit(1); });
