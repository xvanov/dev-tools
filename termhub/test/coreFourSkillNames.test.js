'use strict';

// The names of the skills an opencode agent loaded (Memory & skills, docs/native/HARNESS.md): the plugin sends
// each `skill` tool call's name, the capture keeps it by call id (once per call, across a reload), the opencode
// transcript tally names them too, and the view prefers the capture, then the transcript, then "(skill tool)".
// Also the skills opencode 1.18 lists in its system prompt.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'termhub-skillnames-'));
process.env.TERMHUB_DATA_DIR = dir;

const capture = require('../lib/coreFour/capture.ts');
const coreFour = require('../lib/coreFour/index.ts');
const O = require('../lib/coreFour/harness/opencode.ts');
const M = require('../lib/coreFour/memory.ts');

const PLUGIN = pathToFileURL(path.join(__dirname, '..', 'opencode', 'jarvis-core-four.js')).href;
const waitFor = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

(async () => {
  // ---- the capture: one entry per call id, kept on disk ----
  {
    assert.strictEqual(capture.recordSkill('sk1', { call: 'c1', name: 'pdf' }), true);
    capture.recordSkill('sk1', { call: 'c1', name: 'pdf' }); // the same call again: not counted twice
    capture.recordSkill('sk1', { call: 'c2', name: ' docs ' });
    capture.recordSkill('sk1', { call: 'c3', name: 'pdf' });
    assert.strictEqual(capture.recordSkill('sk1', { call: 'c4', name: '' }), false, 'no name, nothing kept');
    assert.strictEqual(capture.recordSkill('bad id!', { call: 'c5', name: 'pdf' }), false);
    const v = capture.captureView('sk1');
    assert.deepStrictEqual(v.skills_used.map((x) => [x.name, x.count, x.via]), [['pdf', 2, 'skill tool'], ['docs', 1, 'skill tool']]);
    assert.ok(v.skills_used[0].at, 'first use time kept');
    assert.deepStrictEqual(capture.skillsUsed(null), []);
    // Persisted (debounced 1.5 s) and read back by a fresh load.
    await new Promise((r) => setTimeout(r, 1700));
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'core-four', 'sk1.json'), 'utf8'));
    assert.deepStrictEqual(raw.skills.map((x) => [x.call, x.name]), [['c1', 'pdf'], ['c2', 'docs'], ['c3', 'pdf']]);
  }

  // ---- the plugin: a skill call is sent with its name and call id, other tools are not ----
  {
    const got = [];
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => {
        if (req.url === '/cf/sS/_record') got.push(JSON.parse(b));
        res.setHeader('content-type', 'application/json');
        res.end(req.url === '/cf/sS/_steer' ? '{}' : '');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    process.env.JARVIS_CF_URL = `http://127.0.0.1:${srv.address().port}/cf/sS`;
    process.env.JARVIS_PROXIED = 'openrouter';
    const hooks = await (await import(`${PLUGIN}?t=${Date.now()}skills`)).JarvisCoreFour();
    await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_1', callID: 'k0' }, { args: { command: 'ls' } });
    await hooks['tool.execute.before']({ tool: 'skill', sessionID: 'ses_1', callID: 'k1' }, { args: { name: 'customize-opencode' } });
    await hooks['tool.execute.before']({ tool: 'skill', sessionID: 'ses_1', callID: 'k2' }, { args: {} });
    await waitFor(() => got.length);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepStrictEqual(got, [{ harness: 'opencode', sessionID: 'ses_1', skill: { call: 'k1', name: 'customize-opencode' } }], 'sent whatever the provider, only for a named skill call');
    srv.close();
  }

  // ---- sessiond's record(): a skill record goes to the capture, not to the model-call path ----
  {
    const session = { id: 'sk2', kind: 'opencode' };
    assert.strictEqual(await coreFour.record(session, { harness: 'opencode', skill: { call: 'z1', name: 'pdf' } }), true);
    assert.deepStrictEqual(capture.captureView('sk2').skills_used.map((x) => x.name), ['pdf']);
    assert.strictEqual(capture.captureView('sk2').variants.length, 0, 'no model call recorded for it');
    assert.strictEqual(await coreFour.record({ id: 'sk3', kind: 'shell' }, { skill: { call: 'z', name: 'pdf' } }), false, 'a shell takes no records');
  }

  // ---- the opencode transcript tally names the skills in its window ----
  {
    const tool = (name, input) => ({ type: 'tool', tool: name, state: { status: 'completed', input, time: { start: 1, end: 2 } } });
    const msgs = [
      { info: { role: 'assistant', time: { created: 1, completed: 5 }, tokens: { input: 10, output: 5 } }, parts: [tool('skill', { name: 'pdf' }), tool('read', { filePath: '/x' })] },
      { info: { role: 'assistant', time: { created: 6, completed: 9 }, tokens: { input: 10, output: 5 } }, parts: [tool('skill', { name: 'pdf' }), tool('skill', {})] },
    ];
    const t = O.viewFrom({}, msgs, null);
    assert.deepStrictEqual(t.skills, { pdf: 2 });
    assert.strictEqual(t.tools.skill, 3);

    // The view: the capture wins; else the transcript's names, with an unnamed call still counted.
    assert.deepStrictEqual(coreFour.skillsInvoked([{ name: 'docs', via: 'skill tool', at: 'x', count: 1 }], t).map((x) => x.name), ['docs']);
    assert.deepStrictEqual(coreFour.skillsInvoked([], t).map((x) => [x.name, x.count]), [['pdf', 2], ['(skill tool)', 1]]);
    assert.deepStrictEqual(coreFour.skillsInvoked(null, { tools: { skill: 2 } }).map((x) => [x.name, x.count]), [['(skill tool)', 2]], 'an older transcript with no names');
    assert.deepStrictEqual(coreFour.skillsInvoked(null, null), []);
  }

  // ---- skills opencode 1.18 lists in its system prompt ----
  {
    const xml = 'Skills provide specialized instructions.\n<available_skills>\n  <skill>\n    <name>pdf</name>\n    <description>PDFs</description>\n  </skill>\n  <skill>\n    <name>docs</name>\n  </skill>\n</available_skills>';
    assert.deepStrictEqual(M.skillsFromSystem(xml), ['pdf', 'docs']);
    assert.deepStrictEqual(M.skillsFromSystem('Intro\n## Available Skills\n- **pdf**: PDFs\n- **customize-opencode**: config\n\nMore'), ['pdf', 'customize-opencode']);
    assert.strictEqual(M.skillsFromSystem('no skills here'), null);
    const v = M.memoryView(null, { system: xml, tools: [{ name: 'skill', description: 'Load a specialized skill.' }] });
    assert.deepStrictEqual(v.skills.available, ['pdf', 'docs']);
    assert.strictEqual(v.skills.available_source, 'system prompt', 'a skill tool that lists none does not hide the prompt\'s list');
    const w = M.memoryView(null, { system: xml, tools: [{ name: 'skill', description: '<available_skills><skill><name>only</name></skill></available_skills>' }] });
    assert.deepStrictEqual(w.skills.available, ['only']);
    assert.strictEqual(w.skills.available_source, 'skill tool');
  }

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('coreFourSkillNames ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
