'use strict';

// lib/coreFour/memory.ts: memory files and skills detected from a Claude Code transcript and an opencode system
// prompt, and the claude tally carrying them (docs/native/HARNESS.md).

const assert = require('assert');
const M = require('../lib/coreFour/memory.ts');
const C = require('../lib/coreFour/harness/claude.ts');

const J = (o) => JSON.stringify(o) + '\n';
const at = '2026-12-02T10:00:00Z';

// ---- paths ----
assert.ok(M.isMemoryPath('/r/CLAUDE.md') && M.isMemoryPath('C:\\r\\AGENT.md') && M.isMemoryPath('/r/AGENTS.md') && M.isMemoryPath('/r/CLAUDE.local.md'));
assert.ok(M.isMemoryPath('/home/k/.claude/projects/-home-k-x/memory/feedback.md'));
assert.ok(M.isMemoryPath('/r/.claude/rules/style.md'));
assert.ok(!M.isMemoryPath('/r/README.md') && !M.isMemoryPath('/r/src/memory.ts') && !M.isMemoryPath(null));
assert.strictEqual(M.kindOfPath('/home/k/.claude/projects/-x/memory/MEMORY.md'), 'auto-memory');
assert.strictEqual(M.kindOfPath('/home/k/.claude/CLAUDE.md'), 'user');

// ---- a Claude Code transcript ----
const text =
  J({ type: 'attachment', timestamp: at, attachment: { type: 'instructions', files: [
    { path: '/home/k/.claude/CLAUDE.md', type: 'User', content: 'x'.repeat(400) },
    { path: '/r/CLAUDE.md', type: 'Project', content: 'y'.repeat(2000) },
    { path: '/home/k/.claude/projects/-r/memory/MEMORY.md', type: 'AutoMem', content: 'z'.repeat(80) },
  ] } }) +
  J({ type: 'attachment', timestamp: at, attachment: { type: 'skill_listing', names: ['dataviz', 'pdf'], isInitial: true } }) +
  J({ type: 'attachment', timestamp: at, attachment: { type: 'nested_memory', path: '/r/sub/CLAUDE.md', content: { path: '/r/sub/CLAUDE.md', type: 'Project', content: 'n'.repeat(40) } } }) +
  J({ type: 'assistant', timestamp: at, message: { id: 'a1', model: 'claude-opus-5-5', content: [
    { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/r/personal-assistant/AGENT.md' } },
    { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/r/src/x.ts' } },
    { type: 'tool_use', id: 't3', name: 'Skill', input: { skill: 'pdf' } },
    { type: 'tool_use', id: 't4', name: 'Edit', input: { file_path: '/home/k/.claude/projects/-r/memory/MEMORY.md' } },
  ] } }) +
  J({ type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a'.repeat(1200) }] } }) +
  J({ type: 'attachment', timestamp: at, attachment: { type: 'invoked_skills', skills: [{ name: 'pdf', path: 'x' }] } });
{
  const m = M.newMemory();
  for (const line of text.split('\n')) if (line) M.feedLine(m, JSON.parse(line));
  const v = M.memoryView(m);
  const by = Object.fromEntries(v.files.map((f) => [f.path, f]));
  assert.deepStrictEqual(v.files.map((f) => f.how), ['loaded', 'loaded', 'loaded', 'nested', 'read'], 'loaded first, then nested, then read');
  assert.deepStrictEqual([by['/home/k/.claude/CLAUDE.md'].kind, by['/r/CLAUDE.md'].kind, by['/home/k/.claude/projects/-r/memory/MEMORY.md'].kind], ['user', 'project', 'auto-memory']);
  assert.strictEqual(by['/r/CLAUDE.md'].chars, 2000);
  assert.strictEqual(by['/r/CLAUDE.md'].tokens_est, 500);
  assert.strictEqual(by['/r/personal-assistant/AGENT.md'].chars, 1200, 'a read memory file is sized from its tool result');
  assert.ok(!by['/r/src/x.ts'], 'a plain source file is not memory');
  assert.strictEqual(v.loaded_chars, 400 + 2000 + 80 + 40, 'what sits in the context: loaded and nested, not read');
  assert.deepStrictEqual(v.written.map((w) => [w.path, w.tool]), [['/home/k/.claude/projects/-r/memory/MEMORY.md', 'Edit']]);
  assert.deepStrictEqual(v.skills.available, ['dataviz', 'pdf']);
  assert.deepStrictEqual(v.skills.invoked.map((x) => [x.name, x.via, x.count]), [['pdf', 'Skill tool', 2]], 'the Skill call and its attachment are one skill');
  // The view is a copy: asking twice does not count twice.
  assert.deepStrictEqual(M.memoryView(m), v);
}

// ---- older transcripts: "Contents of" blocks in the first user message ----
{
  const m = M.newMemory();
  M.feedLine(m, { type: 'user', timestamp: at, message: { content: '<system-reminder>\nContents of /r/CLAUDE.md (project instructions, checked into the codebase):\n\n' + 'p'.repeat(100) + '\n\nContents of /home/k/.claude/projects/-r/memory/MEMORY.md (user\'s auto-memory, persists across conversations):\n\n' + 'q'.repeat(50) + '\n</system-reminder>' } });
  const v = M.memoryView(m);
  assert.deepStrictEqual(v.files.map((f) => [f.path, f.kind]), [['/r/CLAUDE.md', 'project'], ['/home/k/.claude/projects/-r/memory/MEMORY.md', 'auto-memory']]);
  assert.ok(v.files[0].chars >= 100 && v.files[0].chars < 110);
}

// ---- opencode: the system prompt and the skill tool ----
{
  const sys = 'You are opencode.\nInstructions from: /r/AGENTS.md\n' + 'i'.repeat(300) + '\nInstructions from: /home/k/.config/opencode/AGENTS.md\n' + 'j'.repeat(30);
  assert.deepStrictEqual(M.fromSystemPrompt(sys).map((f) => f.path), ['/r/AGENTS.md', '/home/k/.config/opencode/AGENTS.md']);
  const tools = [{ name: 'bash', description: 'run' }, { name: 'skill', description: 'Load a skill.\n<available_skills>\n<skill>\n<name>pdf</name>\n</skill><skill><name> docs </name></skill></available_skills>' }];
  assert.deepStrictEqual(M.skillsFromTools(tools), ['pdf', 'docs']);
  assert.strictEqual(M.skillsFromTools([{ name: 'bash' }]), null);
  const v = M.memoryView(null, { system: sys, tools, harness: 'opencode' });
  assert.deepStrictEqual(v.files.map((f) => f.how), ['system prompt', 'system prompt']);
  assert.strictEqual(v.files.find((f) => f.path === '/r/AGENTS.md').chars, 301);
  assert.strictEqual(v.skills.available_source, 'skill tool');
}

// ---- the claude tally carries it ----
{
  const t = C.feedTally(C.newTally('x'), text);
  const v = C.tallyView(t);
  assert.strictEqual(v.memory.files.length, 5);
  assert.strictEqual(v.memory.skills.invoked[0].name, 'pdf');
  assert.strictEqual(v.tools.Skill, 1, 'the tally still counts the Skill call as a tool call');
}

console.log('coreFourMemory: ok');
