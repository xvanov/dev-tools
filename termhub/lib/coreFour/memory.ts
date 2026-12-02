'use strict';

// Memory and skills of an agent session: what reached the model *between* calls (docs/native/HARNESS.md). The
// core four is per call (context, model, prompt, tools); memory is what the harness loads into future context
// from files that outlive the conversation, and skills are packaged instructions loaded on demand.
//
// Detected, never configured, from what the session itself records:
//
//   Claude Code  its transcript (~/.claude/projects/<cwd>/<uuid>.jsonl):
//                - `attachment` lines of type `instructions`: the CLAUDE.md files loaded at start, each with its
//                  path, its kind (User, Project, Local, AutoMem: the auto-memory MEMORY.md, Managed) and content
//                - `nested_memory`: a CLAUDE.md under a folder the agent touched, loaded mid-session
//                - `skill_listing`: the skills offered (names); `invoked_skills` and `Skill` tool calls: used
//                - a Read of a memory file (CLAUDE.md, AGENT(S).md, MEMORY.md, ~/.claude/projects/*/memory/*.md,
//                  .claude/rules/*.md): read on purpose; a Write or Edit of one: memory written for later
//                - older transcripts: "Contents of <path> (<what>):" blocks in a user message
//   opencode     its captured system prompt (the capture proxy / plugin): "Instructions from: <path>" blocks
//                (AGENTS.md, CLAUDE.md, the config's `instructions`); skills offered from its `skill` tool's
//                description or (1.18) the system prompt's skill list; skills used from the capture's record of
//                each `skill` tool call (the plugin sends its input's name; index.ts skillsInvoked).
//
// Sizes are characters, tokens estimated as chars / 4 (like the core four's prompt estimate).
//
// Pure: no files, no clock. Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('./harness/types.ts').Json;

interface MemFile { path: string; kind: string; how: string; chars: number | null; at: string | null; count: number }
interface Memory {
  files: Map<string, MemFile>;
  written: Map<string, { path: string; tool: string; at: string | null; count: number }>;
  available: Set<string>;
  invoked: Map<string, { name: string; via: string; at: string | null; count: number }>;
  pendingReads: Map<string, string>;
}

function newMemory(): Memory {
  return { files: new Map(), written: new Map(), available: new Set(), invoked: new Map(), pendingReads: new Map() };
}

/** Claude Code's `instructions` file types as words; unknown ones are kept lower-cased. */
const KINDS: Record<string, string> = { User: 'user', Project: 'project', Local: 'local', AutoMem: 'auto-memory', Managed: 'managed', ExperimentalUltraClaudeMd: 'project' };

/** Pure: is this a file that holds agent memory or standing instructions (by path)? */
function isMemoryPath(p: unknown): boolean {
  const s = String(p || '').replace(/\\/g, '/');
  if (!s) return false;
  if (/(^|\/)(CLAUDE(\.local)?|AGENTS?|MEMORY)\.md$/i.test(s)) return true;
  if (/\/\.claude\/projects\/[^/]+\/memory\/[^/]+\.md$/i.test(s)) return true;
  return /\/\.claude\/rules\/.+\.md$/i.test(s);
}

/** Pure: what kind of memory a path is, when nothing else says. */
function kindOfPath(p: string): string {
  const s = p.replace(/\\/g, '/');
  if (/\/\.claude\/projects\/[^/]+\/memory\//i.test(s)) return 'auto-memory';
  if (/\/\.claude\/CLAUDE\.md$/i.test(s)) return 'user';
  if (/CLAUDE\.local\.md$/i.test(s)) return 'local';
  if (/\/\.claude\/rules\//i.test(s)) return 'rules';
  return 'project';
}

function addFile(m: Memory, path: string, kind: string, how: string, chars: number | null, at: string | null) {
  if (!path) return;
  const had = m.files.get(path);
  if (had) {
    had.count++;
    if (chars != null && (had.chars == null || chars > had.chars)) had.chars = chars;
    // "loaded" (in the context from the start) is the stronger fact than "read" later.
    if (how === 'loaded' && had.how !== 'loaded') { had.how = how; had.kind = kind; }
    return;
  }
  m.files.set(path, { path, kind, how, chars, at, count: 1 });
}

function addInvoked(m: Memory, name: string, via: string, at: string | null) {
  const n = String(name || '').trim().replace(/^\//, '');
  if (!n) return;
  const had = m.invoked.get(n);
  if (had) { had.count++; return; }
  m.invoked.set(n, { name: n, via, at, count: 1 });
}

const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === 'object' && typeof (x as Json).text === 'string' ? (x as Json).text : '')).join('\n');
  return '';
};

/** Pure: "Contents of <path> (<what>):" blocks in a user message (Claude Code before the attachment lines). */
function contentsBlocks(text: string): Array<{ path: string; what: string; chars: number }> {
  const out: Array<{ path: string; what: string; chars: number }> = [];
  const re = /Contents of (\S+) \(([^)\n]{0,120})\):\n/g;
  const hits: Array<{ path: string; what: string; start: number; end: number }> = [];
  let x: RegExpExecArray | null;
  while ((x = re.exec(text))) hits.push({ path: x[1] as string, what: x[2] as string, start: x.index, end: re.lastIndex });
  hits.forEach((h, i) => {
    const stop = i + 1 < hits.length ? (hits[i + 1] as { start: number }).start : (() => { const e = text.indexOf('</system-reminder>', h.end); return e < 0 ? text.length : e; })();
    out.push({ path: h.path, what: h.what, chars: Math.max(0, stop - h.end) });
  });
  return out;
}

/** Pure: the kind a "Contents of" block's description names. */
function kindOfWhat(what: string, p: string): string {
  if (/auto-?memory/i.test(what)) return 'auto-memory';
  if (/private global|user's private|user instructions/i.test(what)) return 'user';
  if (/local/i.test(what)) return 'local';
  if (/project/i.test(what)) return 'project';
  return kindOfPath(p);
}

/** Pure (mutates `m`): one parsed line of a Claude Code transcript. */
function feedLine(m: Memory, o: Json) {
  if (!o || typeof o !== 'object') return;
  const at: string | null = o.timestamp || null;
  if (o.type === 'attachment' && o.attachment && typeof o.attachment === 'object') {
    const a = o.attachment;
    if (a.type === 'instructions' && Array.isArray(a.files)) {
      for (const f of a.files) if (f && f.path) addFile(m, String(f.path), KINDS[String(f.type)] || String(f.type || kindOfPath(String(f.path))).toLowerCase(), 'loaded', typeof f.content === 'string' ? f.content.length : null, at);
    } else if (a.type === 'nested_memory') {
      const c = a.content && typeof a.content === 'object' ? a.content : null;
      const p = String(a.path || c?.path || '');
      const body = typeof c?.content === 'string' ? c.content : typeof a.content === 'string' ? a.content : null;
      if (p) addFile(m, p, c?.type ? KINDS[String(c.type)] || String(c.type).toLowerCase() : kindOfPath(p), 'nested', body == null ? null : body.length, at);
    } else if (a.type === 'skill_listing' && Array.isArray(a.names)) {
      for (const n of a.names) if (n) m.available.add(String(n));
    } else if (a.type === 'invoked_skills' && Array.isArray(a.skills)) {
      for (const s of a.skills) if (s && s.name) addInvoked(m, String(s.name), 'loaded', at);
    }
    return;
  }
  const msg = o.message;
  if (!msg || typeof msg !== 'object') return;
  if (o.type === 'assistant' && Array.isArray(msg.content)) {
    for (const c of msg.content) {
      if (!c || c.type !== 'tool_use') continue;
      const name = String(c.name || '');
      const input = c.input || {};
      if (name === 'Skill') addInvoked(m, String(input.skill || input.command || input.name || ''), 'Skill tool', at);
      else if (name === 'Read' && isMemoryPath(input.file_path)) {
        addFile(m, String(input.file_path), kindOfPath(String(input.file_path)), 'read', null, at);
        if (c.id) m.pendingReads.set(String(c.id), String(input.file_path));
      } else if ((name === 'Write' || name === 'Edit' || name === 'MultiEdit') && isMemoryPath(input.file_path)) {
        const p = String(input.file_path);
        const had = m.written.get(p);
        if (had) had.count++; else m.written.set(p, { path: p, tool: name, at, count: 1 });
      }
    }
  } else if (o.type === 'user') {
    if (Array.isArray(msg.content)) {
      for (const c of msg.content) {
        if (!c || c.type !== 'tool_result') continue;
        const p = m.pendingReads.get(String(c.tool_use_id));
        if (!p) continue;
        m.pendingReads.delete(String(c.tool_use_id));
        const f = m.files.get(p);
        const len = textOf(c.content).length;
        if (f && f.how === 'read' && len && !c.is_error) f.chars = Math.max(f.chars || 0, len);
      }
    }
    const text = textOf(msg.content);
    if (text.includes('Contents of ')) for (const b of contentsBlocks(text)) addFile(m, b.path, kindOfWhat(b.what, b.path), 'loaded', b.chars, at);
  }
}

/** Pure: "Instructions from: <path>" blocks of an opencode system prompt (its AGENTS.md / CLAUDE.md / instructions). */
function fromSystemPrompt(system: string): Array<{ path: string; chars: number }> {
  const s = String(system || '');
  const re = /Instructions from: ?(\S+)\n/g;
  const hits: Array<{ path: string; start: number; end: number }> = [];
  let x: RegExpExecArray | null;
  while ((x = re.exec(s))) hits.push({ path: x[1] as string, start: x.index, end: re.lastIndex });
  return hits.map((h, i) => ({ path: h.path, chars: Math.max(0, (i + 1 < hits.length ? (hits[i + 1] as { start: number }).start : s.length) - h.end) }));
}

/** Pure: skill names an opencode `skill` tool offers (its description lists <available_skills>), or null. */
function skillsFromTools(tools: Json[] | null | undefined): string[] | null {
  const t = (tools || []).find((x) => x && /^skill$/i.test(String(x.name || '')));
  if (!t) return null;
  const d = String(t.description || '');
  const names = [...d.matchAll(/<name>\s*([^<\s][^<]*?)\s*<\/name>/g)].map((x) => x[1] as string);
  return [...new Set(names)];
}

/**
 * Pure: skill names an opencode system prompt lists (1.18 puts them there, not in the skill tool): an
 * <available_skills> block's <name>s, or a "## Available Skills" list of "- **name**: description". Null when none.
 */
function skillsFromSystem(system: string | null | undefined): string[] | null {
  const s = String(system || '');
  const block = /<available_skills>([\s\S]*?)<\/available_skills>/.exec(s);
  if (block) return [...new Set([...String(block[1]).matchAll(/<name>\s*([^<\s][^<]*?)\s*<\/name>/g)].map((x) => x[1] as string))];
  const md = /^## Available Skills\n((?:- \*\*[^*\n]+\*\*.*(?:\n|$))+)/m.exec(s);
  if (md) return [...new Set([...String(md[1]).matchAll(/^- \*\*([^*\n]+)\*\*/gm)].map((x) => (x[1] as string).trim()))];
  return null;
}

const est = (chars: number | null): number | null => (chars == null ? null : Math.round(chars / 4));
const KIND_ORDER = ['managed', 'user', 'project', 'local', 'rules', 'auto-memory'];

/**
 * Pure: the view the panel and Build show. `extra` adds what the capture shows (opencode's system prompt
 * instructions, its skill tool) to what the transcript did. Files: loaded at start first, then nested, then read.
 */
function memoryView(m: Memory | null, extra: { system?: string | null; tools?: Json[] | null; harness?: string } = {}): Json {
  // A copy: the view never changes the tally it reads (it is asked for every few seconds).
  const src = m || newMemory();
  const mem: Memory = { ...src, files: new Map([...src.files].map(([k, v]) => [k, { ...v }])) };
  for (const f of fromSystemPrompt(extra.system || '')) addFile(mem, f.path, kindOfPath(f.path), 'system prompt', f.chars, null);
  const fromTool = skillsFromTools(extra.tools);
  const fromSystem = fromTool && fromTool.length ? null : skillsFromSystem(extra.system);
  const available = mem.available.size ? [...mem.available] : fromTool && fromTool.length ? fromTool : fromSystem || fromTool || [];
  const how = (h: string) => ({ loaded: 0, 'system prompt': 0, nested: 1, read: 2 } as Record<string, number>)[h] ?? 3;
  const files = [...mem.files.values()]
    .sort((a, b) => how(a.how) - how(b.how) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.path.localeCompare(b.path))
    .map((f) => ({ path: f.path, kind: f.kind, how: f.how, chars: f.chars, tokens_est: est(f.chars), at: f.at, count: f.count }));
  const inContext = files.filter((f) => f.how !== 'read');
  const chars = inContext.reduce((t, f) => t + (f.chars || 0), 0);
  return {
    files,
    loaded_chars: chars,
    loaded_tokens_est: est(chars),
    written: [...mem.written.values()],
    skills: {
      available,
      available_source: mem.available.size ? 'transcript' : fromTool && fromTool.length ? 'skill tool' : fromSystem ? 'system prompt' : fromTool ? 'skill tool' : null,
      invoked: [...mem.invoked.values()],
    },
  };
}

module.exports = { newMemory, feedLine, memoryView, fromSystemPrompt, skillsFromTools, skillsFromSystem, isMemoryPath, kindOfPath, contentsBlocks };
