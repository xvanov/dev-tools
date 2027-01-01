'use strict';

// lib/coreFour/harness/claude.ts and harness/opencode.ts (their pure parts), and the facade's control, view and
// dumps (lib/coreFour/index.ts, files.ts) on fake sessions.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-harness-test-'));
process.env.TERMHUB_DATA_DIR = tmp;
delete process.env.TERMHUB_CORE_FOUR;
const C = require('../lib/coreFour/harness/claude.ts');
const O = require('../lib/coreFour/harness/opencode.ts');
const cf = require('../lib/coreFour/index.ts');
const capture = require('../lib/coreFour/capture.ts');

const J = (o) => JSON.stringify(o) + '\n';
const usage = (i, o, cr, cw) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
const asst = (id, u, content, model = 'claude-opus-5-5') => J({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { id, model, usage: u, content } });

// ================= claude =================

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

// ---- a Claude transcript -> entries, and finding a closed one ----
{
  const lines = [
    { type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Hi' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pwd' } }], usage: { input_tokens: 10, output_tokens: 9 } } },
    { type: 'user', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '/x' }] } },
    { type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T00:00:03Z', compactMetadata: { preTokens: 9000 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const e = C.entriesFrom(lines, () => 0.5);
  assert.deepStrictEqual(e.map((x) => x.role), ['user', 'assistant', 'compaction'], 'one reply written as two lines is one entry; a tool result is not a user message');
  assert.deepStrictEqual([e[1].text, e[1].tools[0].name, e[1].tools[0].ok, e[1].tools[0].size, e[1].usage.out, e[1].cost], ['Hi', 'Bash', true, 2, 9, 0.5]);
  assert.strictEqual(e[2].tokens, 9000);
  assert.ok(C.entriesFrom(lines)[1].cost > 0, 'list prices by default');

  const projects = path.join(tmp, 'projects');
  const uuid = '0f1e2d3c-4b5a-4968-8776-655443322110';
  fs.mkdirSync(path.join(projects, '-w-x'), { recursive: true });
  fs.writeFileSync(path.join(projects, '-w-x', `${uuid}.jsonl`), lines);
  assert.strictEqual(C.transcriptFor(uuid, projects), path.join(projects, '-w-x', `${uuid}.jsonl`));
  assert.strictEqual(C.transcriptFor('../../etc/passwd', projects), null, 'only a strict uuid is looked up');
  assert.strictEqual(C.transcriptFor('0f1e2d3c-4b5a-4968-8776-000000000000', projects), null);
}

// ---- the command line: restart with a Change, same conversation ----
{
  const R = (cmd, ch, files = { system: '/d/u.system.md', append: '/d/u.append.md' }) => C.relaunchCommand(cmd, 'u-1', ch, files);
  assert.strictEqual(R('claude --session-id u-1 --dangerously-skip-permissions', { model: 'opus', effort: 'high' }),
    'claude --resume u-1 --model opus --effort high --dangerously-skip-permissions');
  // Build-style command: other flags kept, the first-message prompt dropped, the changed flag replaced.
  const build = 'claude --dangerously-skip-permissions --model claude-sonnet-5-5 --strict-mcp-config --effort medium --mcp-config /a/b.json --settings "/x y/s.json" --tools "Bash,Read" --session-id u-1 "Read /p/PROMPT.md for your full instructions."';
  const out = R(build, { model: 'haiku' });
  assert.match(out, /^claude --resume u-1 /);
  assert.match(out, /--strict-mcp-config/);
  assert.match(out, /--mcp-config \/a\/b\.json/);
  assert.match(out, /--settings "\/x y\/s\.json"/);
  assert.match(out, /--tools "Bash,Read"/, 'the built-in tool set is not the Change\'s: kept as typed');
  assert.match(out, /--model haiku --effort medium/);
  assert.doesNotMatch(out, /PROMPT\.md|--session-id|sonnet/);
  // Prompts go by file and turn the prompt snapshot off, or resume would reuse the old prompt; tools off are deny rules, last.
  assert.strictEqual(R('claude --permission-mode dontAsk', { appendPrompt: 'be brief', tools: { 'Bash(rm:*)': false, WebFetch: false, Read: true } }),
    'claude --resume u-1 --permission-mode dontAsk --append-system-prompt-file "/d/u.append.md" --system-prompt-snapshot off --disallowedTools "Bash(rm:*),WebFetch"');
  assert.strictEqual(R('claude', { systemPrompt: 'You are X.', appendPrompt: 'And brief.', agent: 'reviewer' }),
    'claude --resume u-1 --agent reviewer --system-prompt-file "/d/u.system.md" --append-system-prompt-file "/d/u.append.md" --system-prompt-snapshot off --dangerously-skip-permissions', 'own prompt and appended prompt both apply');
  assert.strictEqual(R('claude --append-system-prompt-file "/f.md" --system-prompt-snapshot off', { effort: 'low' }),
    'claude --resume u-1 --effort low --append-system-prompt-file "/f.md" --system-prompt-snapshot off --dangerously-skip-permissions');
  assert.strictEqual(R('claude --model opus --append-system-prompt-file "/f.md" --disallowedTools "WebFetch"', { model: null, appendPrompt: null, tools: null }),
    'claude --resume u-1 --system-prompt-snapshot off --dangerously-skip-permissions', 'null takes a flag away');
  assert.strictEqual(R('claude --dangerously-skip-permissions && echo done', { permissionMode: 'plan' }), 'claude --resume u-1 --permission-mode plan && echo done');
  assert.strictEqual(R('claude --disallowedTools "WebFetch,Bash(rm:*)" --model haiku', { effort: 'max' }),
    'claude --resume u-1 --model haiku --effort max --disallowedTools "WebFetch,Bash(rm:*)" --dangerously-skip-permissions', 'untouched deny rules are kept');

  // ... and read back as the Change in force.
  const st = C.changeFromCommand('claude --resume u-1 --model haiku --effort low --agent rev --disallowedTools "Bash(rm:*),WebFetch" --dangerously-skip-permissions', { env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '2000' } },
    { tiers: [{ alias: 'cc-haiku', harness: 'claude', model: 'haiku', thinking: 'low' }] });
  assert.deepStrictEqual(st, { model: 'haiku', effort: 'low', agent: 'rev', maxTokens: 2000, tools: { 'Bash(rm:*)': false, WebFetch: false }, permissionMode: 'bypassPermissions', tier: 'cc-haiku' });
  const pf = path.join(capture.captureDir(), 'u-1.system.md');
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  fs.writeFileSync(pf, 'Own prompt.');
  assert.strictEqual(C.changeFromCommand(`claude --system-prompt-file "${pf}"`, null, { tiers: [] }).systemPrompt, 'Own prompt.', 'a prompt file termhub wrote is read back');
  assert.strictEqual(C.changeFromCommand('claude --system-prompt-file "/etc/hostname"', null, { tiers: [] }).systemPrompt, undefined, 'any other file is not read');
  assert.strictEqual(C.changeFromCommand('claude --append-system-prompt "be brief"', null, { tiers: [] }).appendPrompt, 'be brief');

  // The output cap rides the env spec.
  assert.deepStrictEqual(C.withMaxTokens(null, 4000), { env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4000' }, unset: [] });
  assert.deepStrictEqual(C.withMaxTokens({ env: { A: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9' }, unset: ['GH_TOKEN'] }, null), { env: { A: '1' }, unset: ['GH_TOKEN'] }, 'the rest of the spec is kept');
  assert.strictEqual(C.withMaxTokens({ env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9' }, unset: [] }, null), null);
  const keep = { env: { A: '1' }, unset: [] };
  assert.strictEqual(C.withMaxTokens(keep, undefined), keep);
}

// ================= opencode =================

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
  const sp = O.viewFrom({}, [{ info: { role: 'assistant', time: { created: 0, completed: 3000 }, tokens: { output: 150, reasoning: 50 } }, parts: [{ type: 'tool', tool: 'bash', state: { status: 'completed', time: { start: 1000, end: 2000 } } }] }], null);
  assert.strictEqual(sp.tps, 100, '200 tokens over 2 s of answering (3 s minus 1 s of tools)');
}

// ---- opencode messages -> entries ----
{
  const messages = [
    { info: { role: 'user', time: { created: 1 } }, parts: [{ type: 'text', text: 'Fix the bug' }, { type: 'file', mime: 'image/png' }, { type: 'text', text: 'hidden', synthetic: true }] },
    { info: { role: 'assistant', providerID: 'openrouter', modelID: 'z-ai/glm', time: { created: 2 }, cost: 0.002, tokens: { input: 1000, output: 200, reasoning: 30, cache: { read: 5000, write: 100 } } },
      parts: [{ type: 'text', text: 'Looking.' }, { type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls -la' }, output: 'x'.repeat(2048) } }, { type: 'tool', tool: 'read', state: { status: 'error', input: { filePath: '/a' }, error: 'nope' } }] },
    { info: { role: 'user', time: { created: 3 } }, parts: [{ type: 'compaction', auto: true }] },
  ];
  const entries = O.entriesFrom(messages);
  assert.deepStrictEqual(entries.map((e) => e.role), ['user', 'assistant', 'compaction']);
  assert.ok(entries[0].text.includes('[image]') && !entries[0].text.includes('hidden'));
  assert.deepStrictEqual(entries[1].tools.map((t) => [t.name, t.ok, t.size, t.args]), [['bash', true, 2048, 'command="ls -la"'], ['read', false, 4, 'filePath="/a"']]);
  assert.deepStrictEqual([entries[1].model, entries[1].usage.reasoning, entries[1].cost], ['openrouter/z-ai/glm', 30, 0.002]);
}

// ---- the plugin record ----
{
  const tools = [{ name: 'bash', description: 'Run', input_schema: { type: 'object' } }, { name: 'read', description: 'Read', input_schema: { type: 'object' } }];
  const r = O.summarizeRecord({ provider: 'opencode', model: 'big-pickle', agent: 'build', variant: 'high', system: ['You are opencode.', 'More.'], disabled_tools: ['bash'], max_tokens: 400 }, tools);
  assert.deepStrictEqual([r.model, r.agent, r.effort, r.max_tokens, r.tool_names], ['opencode/big-pickle', 'build', 'high', 400, ['read']], 'a tool switched off was not offered');
  assert.strictEqual(r.chars.system, 'You are opencode.\nMore.'.length);
  assert.notStrictEqual(O.summarizeRecord({ agent: 'title', system: ['You are opencode.', 'More.'] }, tools).variant, r.variant, 'agents are separate variants');
}

// ---- start: the initial Change, plugin env, provider keys, the registry ----
{
  const stack = { default: 'cheap', tiers: [
    { alias: 'cheap', harness: 'opencode', model: 'openrouter/deepseek/x', thinking: 'high', maxTokens: 4096 },
    { alias: 'cc', harness: 'claude', model: 'sonnet' },
  ] };
  const key = { OPENROUTER_API_KEY: 'k' };
  const saved = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  assert.deepStrictEqual(O.initialChange(key, 'opencode', stack), { state: { tier: 'cheap', model: 'openrouter/deepseek/x', effort: 'high', maxTokens: 4096 }, note: null }, 'the default tier');
  assert.deepStrictEqual(O.initialChange(key, 'opencode -m opencode/big-pickle', stack).state, null, 'a command that names a model keeps it');
  assert.deepStrictEqual(O.initialChange(key, 'local-agent code --think low', stack), { state: null, note: null }, 'the local agent is never moved to a cloud tier');
  assert.deepStrictEqual(O.initialChange(key, 'opencode --session ses_abc', stack).state, null, 'a resumed conversation keeps its model');
  assert.strictEqual(O.initialChange(key, 'opencode', { default: 'cc', tiers: stack.tiers }).state, null, 'a claude default is not an opencode Change');
  const nokey = O.initialChange({}, 'opencode', stack);
  assert.strictEqual(nokey.state, null);
  assert.match(nokey.note, /no OpenRouter key/);
  assert.deepStrictEqual(O.initialChange({ JARVIS_STEER: JSON.stringify({ variant: 'low', maxTokens: 2000 }) }, 'opencode -m a/b', stack).state, { effort: 'low', maxTokens: 2000 }, 'Build\'s JARVIS_STEER (with `variant`)');
  assert.match(O.initialChange({ JARVIS_STEER: '{"model":"x;y"}' }, 'opencode', stack).note, /JARVIS_STEER ignored/);
  if (saved !== undefined) process.env.OPENROUTER_API_KEY = saved;
  assert.deepStrictEqual(O.pluginSteer({ effort: 'high', tier: 't' }), { effort: 'high', tier: 't', variant: 'high' }, 'variant beside effort for older plugins');

  // The config: the caller's kept, the plugin added, OpenRouter through the proxy, the jarvis MCP server.
  const urls = { cf: 'http://127.0.0.1:1/cf/s1', openrouter: 'http://127.0.0.1:1/cf/s1/openrouter', mcp: 'http://127.0.0.1:1/cf/s1/mcp' };
  const caller = { agent: { x: { mode: 'primary' } }, plugin: ['file:///other.js'], mcp: { pa: { type: 'local', command: ['pa', 'mcp'] } }, provider: { openrouter: { options: { headers: { 'X-Title': 'build' } }, models: { 'a/b': {} } }, anthropic: { options: { timeout: 1 } } } };
  const e = O.configEnv(urls, { OPENCODE_CONFIG_CONTENT: JSON.stringify(caller) });
  const cfg = JSON.parse(e.OPENCODE_CONFIG_CONTENT);
  assert.deepStrictEqual(Object.keys(cfg.agent), ['x'], 'the caller\'s config is kept');
  assert.strictEqual(cfg.plugin.length, 2);
  assert.ok(/jarvis-core-four\.js$/.test(cfg.plugin[1]));
  assert.deepStrictEqual(cfg.provider.openrouter, { options: { headers: { 'X-Title': 'build' }, baseURL: 'http://127.0.0.1:1/cf/s1/openrouter/api/v1' }, models: { 'a/b': {} } }, 'OpenRouter through the proxy; the caller\'s provider options kept');
  assert.deepStrictEqual(cfg.provider.anthropic, caller.provider.anthropic, 'other providers untouched');
  assert.deepStrictEqual(cfg.mcp, { pa: caller.mcp.pa, jarvis: { type: 'remote', url: urls.mcp, enabled: true } }, 'the caller\'s MCP servers kept, jarvis added');
  assert.deepStrictEqual([e.JARVIS_CF_URL, e.JARVIS_PROXIED], [urls.cf, 'openrouter'], 'the plugin is told OpenRouter is captured by the proxy');
  assert.strictEqual(JSON.parse(O.configEnv(urls, { OPENCODE_CONFIG_CONTENT: e.OPENCODE_CONFIG_CONTENT }).OPENCODE_CONFIG_CONTENT).plugin.length, 2, 'merging twice adds nothing');
  const own = O.configEnv(urls, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { openrouter: { options: { baseURL: 'https://my.gateway/v1' } } }, mcp: { jarvis: { type: 'remote', url: 'http://mine' } } }) });
  const ownCfg = JSON.parse(own.OPENCODE_CONFIG_CONTENT);
  assert.deepStrictEqual([ownCfg.provider.openrouter.options.baseURL, ownCfg.mcp.jarvis.url, own.JARVIS_PROXIED], ['https://my.gateway/v1', 'http://mine', ''], 'a caller\'s own base URL and jarvis entry win; then OpenRouter is not proxied and the plugin records it');
  const bare = JSON.parse(O.configEnv(urls, {}).OPENCODE_CONFIG_CONTENT);
  assert.deepStrictEqual(Object.keys(bare).sort(), ['mcp', 'plugin', 'provider']);
  assert.ok(fs.existsSync(O.PLUGIN_FILE), 'the plugin file is where the env points');
  assert.deepStrictEqual(O.configEnv(urls, { OPENCODE_CONFIG_CONTENT: 'not json' }), {}, 'config that is not JSON is left alone');
  assert.deepStrictEqual(O.configEnv({ cf: null, openrouter: null, mcp: null }, {}), {}, 'no capture address: nothing added');
  const envFile = path.join(tmp, 'keys.env');
  fs.writeFileSync(envFile, 'OPENROUTER_KEY=sk-test-123\n');
  const saved2 = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  assert.deepStrictEqual(O.providerEnv({}, [envFile]), { OPENROUTER_API_KEY: 'sk-test-123' });
  assert.deepStrictEqual(O.providerEnv({ OPENROUTER_API_KEY: 'mine' }, [envFile]), {}, 'the caller\'s key wins');
  if (saved2 !== undefined) process.env.OPENROUTER_API_KEY = saved2;

  const reg = O.parseModelsVerbose('openrouter/z-ai/glm\n{\n  "id": "z-ai/glm",\n  "name": "GLM",\n  "cost": {"input": 0.15, "output": 0.5},\n  "limit": {"context": 1000},\n  "variants": {"low": {}, "high": {}}\n}\nopencode/x\n{"id":"x","name":"X"}\n');
  assert.deepStrictEqual([...reg.keys()], ['openrouter/z-ai/glm', 'opencode/x']);
  assert.deepStrictEqual(reg.get('openrouter/z-ai/glm').variants, ['low', 'high']);
  assert.strictEqual(reg.get('openrouter/z-ai/glm').id, 'z-ai/glm');
}

// ================= the facade: harnesses, control, view, dumps =================
(async () => {
  assert.strictEqual(cf.harnessFor('claude').kind, 'claude');
  assert.strictEqual(cf.harnessFor('opencode').kind, 'opencode');
  assert.strictEqual(cf.harnessFor('shell'), null, 'nothing is injected into a shell');
  assert.strictEqual(cf.harnessFor('shell', { view: true }).kind, 'claude', 'but a shell may be running claude by hand');
  assert.strictEqual(cf.harnessFor('opencode').controls.permissionMode, 'unsupported');
  assert.ok(Object.values(cf.harnessFor('claude').controls).every((x) => x === 'restart' || x === 'live'));

  // A fake archive and Session class: restartSession swaps the session like sessiond does.
  const archive = { rows: new Map(), patched: [], remove(id) { this.rows.delete(id); }, upsert(e) { this.rows.set(e.id, e); }, patch(id, f) { this.patched.push([id, f]); } };
  let seq = 0;
  class FakeSession {
    constructor(o) { Object.assign(this, o); this.id = `new${++seq}`; this.kind = 'claude'; }
    archiveEntry() { return { id: this.id, command: this.command, envSpec: this.envSpec }; }
    info() { return { id: this.id, command: this.command, kind: this.kind }; }
  }
  const sessions = new Map();
  const deps = { sessions, archive, Session: FakeSession, track: () => {} };
  const typed = [];
  const claudeS = {
    id: 'c1', kind: 'claude', cwd: '/w', title: 'T', cols: 80, rows: 24, links: null, noRc: false,
    agentSessionId: '0f1e2d3c-4b5a-4968-8776-655443322110', command: 'claude --resume 0f1e2d3c-4b5a-4968-8776-655443322110 --model haiku --dangerously-skip-permissions',
    envSpec: null, transcriptFile: () => null, write: (d) => typed.push(d), killed: false, async kill() { this.killed = true; },
  };
  sessions.set('c1', claudeS);
  archive.upsert({ id: 'c1' });
  let r = await cf.control(claudeS, { systemPrompt: 'You are terse.', maxTokens: 3000, effort: 'low' }, deps);
  assert.strictEqual(r.status, 201, JSON.stringify(r.payload));
  assert.strictEqual(r.payload.replaced, 'c1');
  assert.ok(claudeS.killed && !sessions.has('c1') && !archive.rows.has('c1'), 'the old terminal is closed and forgotten');
  const s2 = sessions.get(r.payload.id);
  assert.match(s2.command, /^claude --resume 0f1e2d3c-4b5a-4968-8776-655443322110 --model haiku --effort low --dangerously-skip-permissions --system-prompt-file ".*0f1e2d3c-4b5a-4968-8776-655443322110\.system\.md" --system-prompt-snapshot off$/);
  assert.deepStrictEqual(s2.envSpec, { env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '3000' }, unset: [] }, 'the output cap is in the new session\'s env spec');
  assert.ok(archive.rows.has(s2.id), 'the new one takes its place in the archive');
  assert.strictEqual(fs.readFileSync(path.join(capture.captureDir(), '0f1e2d3c-4b5a-4968-8776-655443322110.system.md'), 'utf8'), 'You are terse.');
  // Read back from the new command line and env: the Change in force.
  const cur = cf.harnessFor('claude').current(s2);
  assert.deepStrictEqual([cur.systemPrompt, cur.maxTokens, cur.effort, cur.model], ['You are terse.', 3000, 'low', 'haiku']);

  // The core_four tool: one --mcp-config naming this session's file, also across a restart (sessiond's port is
  // set here so spawn has an address to write).
  capture.setPort(4321);
  const claudeH = cf.harnessFor('claude');
  const sp1 = claudeH.spawn({ id: 'c9' }, {}, 'claude --session-id u-9 --strict-mcp-config --mcp-config /w/build-1.mcp.json --dangerously-skip-permissions "Read the plan"');
  const mcpFile = path.join(capture.captureDir(), 'c9.jarvis-mcp.json');
  assert.strictEqual(sp1.command, `claude --session-id u-9 --strict-mcp-config --mcp-config /w/build-1.mcp.json --dangerously-skip-permissions "Read the plan" --mcp-config "${mcpFile}"`, 'last, after the first-message prompt, beside Build\'s own');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(mcpFile, 'utf8')), { mcpServers: { jarvis: { type: 'http', url: 'http://127.0.0.1:4321/cf/c9/mcp' } } });
  assert.strictEqual(sp1.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:4321/cf/c9/anthropic');
  const relaunched = C.relaunchCommand(sp1.command, 'u-9', { model: 'haiku' });
  const sp2 = claudeH.spawn({ id: 'c10' }, {}, relaunched);
  assert.strictEqual(sp2.command.match(/--mcp-config/g).length, 2, 'Build\'s and exactly one of ours');
  assert.match(sp2.command, /c10\.jarvis-mcp\.json"$/, 'the new session\'s file, not the old one\'s');
  assert.doesNotMatch(sp2.command, /c9\.jarvis-mcp/);
  assert.match(sp2.command, /--mcp-config \/w\/build-1\.mcp\.json/);
  assert.strictEqual(claudeH.spawn({ id: 'c11' }, {}, 'claude --resume u && echo done').command, `claude --resume u --mcp-config "${path.join(capture.captureDir(), 'c11.jarvis-mcp.json')}" && echo done`, 'before a following command');
  capture.setPort(null);
  assert.strictEqual(claudeH.spawn({ id: 'c12' }, {}, sp2.command).command.match(/jarvis-mcp/g), null, 'no address (capture off): a stale flag is removed, none added');

  r = await cf.control(claudeS, { compact: 'keep the plan' }, deps);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(typed, ['/compact keep the plan', '\r'], 'compact is typed, live');
  assert.strictEqual((await cf.control(claudeS, {}, deps)).status, 400, 'nothing to change');
  assert.strictEqual((await cf.control(claudeS, { model: 'openrouter/x/y' }, deps)).status, 400, 'a Claude model has no provider/');
  assert.strictEqual((await cf.control(claudeS, { effort: 'turbo' }, deps)).status, 400);
  assert.strictEqual((await cf.control({ ...claudeS, links: { external: 'build-42' } }, { model: 'opus' }, deps)).status, 409, 'a Build run is view only');
  assert.strictEqual((await cf.control({ ...claudeS, agentSessionId: null }, { model: 'opus' }, deps)).status, 400);
  assert.strictEqual((await cf.control({ ...claudeS, kind: 'shell' }, { model: 'opus' }, deps)).status, 400);
  assert.strictEqual((await cf.control(null, {}, deps)).status, 404);

  // opencode: live, kept in the archive.
  const oc = { id: 'o1', kind: 'opencode', cwd: '/w', command: 'opencode', agentSessionId: null, coreFourCapture: true, coreFourChange: { tier: 'workhorse-bm', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high', maxTokens: 65536 }, transcriptFile: () => null };
  r = await cf.control(oc, { systemPrompt: 'You are a parrot.', maxTokens: 400 }, deps);
  assert.strictEqual(r.status, 200, JSON.stringify(r.payload));
  assert.deepStrictEqual(oc.coreFourChange, { tier: 'workhorse-bm', model: 'openrouter/deepseek/deepseek-v4.1-flash-1017', effort: 'high', maxTokens: 400, systemPrompt: 'You are a parrot.' });
  assert.deepStrictEqual(archive.patched.pop(), ['o1', { coreFourChange: oc.coreFourChange }], 'the steer is kept in the archive entry');
  assert.deepStrictEqual(r.payload.view.controls, cf.harnessFor('opencode').controls, 'the view carries the controls');
  assert.deepStrictEqual(cf.steer(oc).variant, 'high', 'the plugin reads it through _steer');
  r = await cf.control(oc, { tier: 'cc-haiku' }, deps);
  assert.strictEqual(r.status, 400, 'a claude tier is refused for opencode');
  r = await cf.control(oc, { permissionMode: 'plan' }, deps);
  assert.strictEqual(r.status, 400);
  assert.match(r.payload.error, /opencode does not support permissionMode/);
  assert.strictEqual((await cf.control(oc, { model: 'noslash' }, deps)).status, 400, 'an opencode model is provider/model');
  assert.strictEqual((await cf.control(oc, { compact: true }, deps)).status, 409, 'no API yet: no compact');
  r = await cf.control(oc, { clear: true }, deps);
  assert.strictEqual(oc.coreFourChange, null);
  assert.deepStrictEqual(archive.patched.pop(), ['o1', { coreFourChange: null }]);
  assert.strictEqual((await cf.control({ ...oc, coreFourCapture: false }, { model: 'a/b' }, deps)).status, 409, 'no plugin, no steer');

  // A restored opencode session keeps the Change it was given; a new one starts on the default tier.
  const restored = { id: 'o2', kind: 'opencode', coreFourChange: { systemPrompt: 'kept' } };
  cf.spawn(restored, { OPENROUTER_API_KEY: 'k' }, 'opencode --session ses_abcdefgh');
  assert.deepStrictEqual(restored.coreFourChange, { systemPrompt: 'kept' });
  const fresh = { id: 'o3', kind: 'opencode', coreFourChange: null };
  const sp = cf.spawn(fresh, { OPENROUTER_API_KEY: 'k' }, 'opencode');
  assert.strictEqual(fresh.coreFourChange.tier, 'workhorse-bm');
  assert.strictEqual(sp.capturing, false, 'no sessiond port in a test: nothing to capture to');
  assert.deepStrictEqual(cf.spawn({ id: 'x', kind: 'shell' }, {}, 'ls'), { env: {}, command: 'ls', capturing: false });

  // The view and the footer line.
  capture.record('o1', { variant: 'vA', model: 'openrouter/deepseek/x', agent: 'build', effort: 'high', system: ['S'], tools: [], tool_names: [], chars: { system: 1 } });
  oc.coreFourChange = { tier: 'workhorse-bm' };
  const v = await cf.view(oc);
  assert.deepStrictEqual([v.harness, v.capturing, v.change.tier, v.capture.count], ['opencode', true, 'workhorse-bm', 1]);
  const line = cf.summary(oc);
  assert.deepStrictEqual([line.harness, line.model, line.effort, line.tier], ['opencode', 'openrouter/deepseek/x', 'high', 'workhorse-bm']);
  assert.strictEqual(await cf.view({ id: 'sh', kind: 'shell', transcriptFile: () => null }), null, 'a shell with nothing to show');

  // Dumps: a closed session, by harness, with the old spelling still read; ids checked.
  const q = (s) => new URLSearchParams(s);
  await assert.rejects(cf.dumpClosed(q('harness=pi&agent_session=x&capture=c')), /harness/);
  await assert.rejects(cf.dumpClosed(q('harness=claude&capture=c')), /agent_session/);
  await assert.rejects(cf.dumpClosed(q('harness=claude&agent_session=0f1e2d3c-4b5a-4968-8776-655443322110&capture=../x')), /capture/);
  await assert.rejects(cf.dumpClosed(q('harness=claude&agent_session=../../etc/passwd&capture=c1')), (e) => e.status === 400);
  await assert.rejects(cf.dumpClosed(q('opencode=not-a-ses&capture=c1')), (e) => e.status === 400 && /ses_/.test(e.message), 'opencode= is harness=opencode');

  // files(): a fake harness's entries, the capture's main prompt and tools, a stack.
  const { files } = require('../lib/coreFour/files.ts');
  capture.record('fx', { variant: 'vM', model: 'm/x', agent: 'build', prompt_mode: 'override', system: ['You are X.'], tools: [{ name: 'bash', input_schema: { type: 'object' } }], tool_names: ['bash'], chars: { system: 10 } });
  const fake = { kind: 'opencode', async entries() { return { entries: [{ role: 'assistant', at: 1, text: 'hi', thinking: 0, tools: [{ name: 'bash', args: '', ok: true, size: 1 }], usage: { in: 1, out: 1, cr: 0, cw: 0, reasoning: 0 }, cost: 0.1, model: 'm/x' }], model: 'm/x', effort: null, window: 1000, prices: null, file: 'opencode ses_x', port: null }; } };
  const four = await files(fake, { agentSession: 'ses_x', capture: 'fx', cwd: '/w' }, { tier: 't1', disabled: ['webfetch'] }, async () => ({ file: '/s.json', tiers: [{ alias: 't1', label: 'TIER ONE', harness: 'opencode', model: 'm/x', perf: 90 }] }));
  assert.deepStrictEqual(Object.keys(four), ['context.md', 'model.md', 'system-prompt.md', 'tools.md']);
  assert.match(four['context.md'], /- model {3}\| TIER ONE \| perf 90 \| 1K ctx/);
  assert.match(four['model.md'], /✦ TIER ONE/);
  assert.match(four['system-prompt.md'], /full override[\s\S]*You are X\./);
  assert.match(four['tools.md'], /bash ×1[\s\S]*- off {5}\| webfetch[\s\S]*declare function bash/);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourHarness ok');
})().catch((e) => { console.error(e); process.exit(1); });
