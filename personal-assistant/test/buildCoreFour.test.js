'use strict';

// A Build run's core four as observed (src/build/coreFour.ts, D34): compactions in the transcript
// parse (track.ts), the four markdown files, and the end-of-run snapshot read from a fake termhub.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-cf-'));
process.env.PA_DATA_DIR = path.join(dir, 'data');
process.env.PA_SUMMARY = '0';

const J = (o) => JSON.stringify(o);

(async () => {
  // A fake termhub answering the run's session.
  const SYS = 'You are Claude Code.\nBe careful.';
  const capture = {
    variants: [{ variant: 'v1', model: 'claude-opus-5-5', count: 3, tools: 2, tool_names: ['Bash', 'Read'], preview: 'You are Claude Code.' }],
    main: 'v1', count: 3, tps: 80.5,
    last: { model: 'claude-opus-5-5', effort: 'high', thinking: 'adaptive', chars: { system: 100, tools: 300, messages: 600 }, context: 5000 },
  };
  const transcript = {
    model: 'claude-opus-5-5', context: { tokens: 5000, window: 1000000, pct: 0.5 }, totals: { in: 10, out: 20, cache_read: 4000, cache_write: 900, cost_usd: 0.05, messages: 2 },
    compactions: [{ at: '2026-12-01T10:00:00Z', trigger: 'auto', pre: 9000, post: 1000 }], tools: { Bash: 2 }, tool_calls: 2, tool_errors: 0,
    turns: [{ at: '2026-12-01T10:01:00Z', model: 'claude-opus-5-5', in: 5, out: 10, cache_read: 2000, cache_write: 400, context: 2405, cost_usd: 0.02, text: 'Looking.', tools: ['Bash'] }],
  };
  const seen = [];
  const hub = http.createServer((req, res) => {
    seen.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/sessions/s1/core-four') return res.end(J({ id: 's1', kind: 'claude', capture, transcript }));
    if (req.url === '/api/sessions/s1/core-four?variant=v1') return res.end(J({ variant: 'v1', model: 'claude-opus-5-5', system: SYS, system_chars: SYS.length, system_tokens_est: 8, tools_ts: 'declare function Bash(params: {}): Promise<ToolResult>;', tools_tokens_est: 75, tool_names: ['Bash', 'Read'] }));
    res.statusCode = 404;
    res.end(J({ error: 'none' }));
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  process.env.PA_TERMHUB_URL = `http://127.0.0.1:${hub.address().port}`;

  const T = require('../src/build/track.ts');
  const CF = require('../src/build/coreFour.ts');

  // Compactions in the transcript parse, and on the run's context.
  const text = [
    J({ type: 'assistant', timestamp: '2026-12-01T10:00:00Z', message: { id: 'a', model: 'claude-opus-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: [] } }),
    J({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-12-01T10:00:05Z', compactMetadata: { trigger: 'manual', preTokens: 300000, postTokens: 20000 } }),
  ].join('\n');
  const p = T.parseAgent(text, 'opus');
  assert.deepStrictEqual(p.compactions, [{ at: '2026-12-01T10:00:05Z', trigger: 'manual', pre: 300000, post: 20000 }]);
  const sum = T.summarize([{ id: 'main', kind: 'main', parsed: p }], { runLive: false });
  assert.strictEqual(sum.context.compactions.length, 1, 'the run context carries the compactions');

  const run = { id: 7, task: 'Fix the build', model: 'opus', profile: 'feature', effort: 'high', permission_mode: null, session_id: 's1', machine: null };
  const track = { context: { tokens: 5000, window: 1000000, pct: 1, model: 'claude-opus-5-5', compactions: [] }, totals: { cost_usd: 0.05 }, agents: [{ kind: 'main', type: 'main', model: 'claude-opus-5-5', cost_usd: 0.05, call_count: 2, by_name: { Bash: 2 } }] };

  // The view, and a 404 is null (an old termhub, or no session).
  const v = await CF.view(run);
  assert.strictEqual(v.capture.main, 'v1');
  assert.strictEqual(await CF.view({ ...run, session_id: 'nope' }), null);
  assert.strictEqual(await CF.view({ ...run, session_id: null }), null, 'no session, no call');

  // The pure renders.
  const ctx = CF.renderContext(run, track, v);
  assert.match(ctx, /- context \| 5k \/ 1\.0M tokens \(0\.5%\)/);
  assert.match(ctx, /auto 9k→1k/);
  assert.match(ctx, /Looking\./);
  assert.match(ctx, /→ Bash/);
  assert.match(CF.renderModel(run, track, v), /ran {5}\| claude-opus-5-5 · effort high · thinking adaptive/);
  assert.match(CF.renderPrompt(run, null), /Not captured/);
  assert.match(CF.renderTools(run, null, track), /used \| Bash ×2/);

  // The end-of-run snapshot.
  const out = await CF.snapshot(run, track, path.join(dir, 'run-7'));
  const files = fs.readdirSync(out).sort();
  assert.deepStrictEqual(files, ['capture.json', 'context.md', 'model.md', 'system-prompt.md', 'tools.md']);
  assert.ok(fs.readFileSync(path.join(out, 'system-prompt.md'), 'utf8').includes(SYS), 'the prompt is kept verbatim');
  assert.match(fs.readFileSync(path.join(out, 'tools.md'), 'utf8'), /declare function Bash/);

  // termhub down: the snapshot still writes what the transcript knows, and never throws.
  hub.close();
  const out2 = await CF.snapshot(run, track, path.join(dir, 'run-8'));
  assert.match(fs.readFileSync(path.join(out2, 'system-prompt.md'), 'utf8'), /Not captured/);
  assert.ok(!fs.existsSync(path.join(out2, 'capture.json')));

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('buildCoreFour ok');
})().catch((e) => { console.error(e); process.exit(1); });
