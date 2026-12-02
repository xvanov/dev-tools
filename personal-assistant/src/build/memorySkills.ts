'use strict';

// Memory & skills of a Build run: what reached the agent *between* calls (docs/native/HARNESS.md). Two sources:
//
//   the harness   instruction and memory files (CLAUDE.md, AGENT(S).md, the auto-memory MEMORY.md, nested ones),
//                 memory files the agent read or wrote, skills offered and used: detected by termhub from the
//                 run's transcript or captured system prompt (termhub/lib/coreFour/memory.ts), returned with its
//                 core-four view (`memory`); kept in the run folder at the end (core-four/memory.json).
//   Jarvis        what Build itself put in the first prompt (<worktrees>/build-<run>.PROMPT.md): the task, the
//                 Plan card's summary and detail (the PA's own memory of the ask), the Loop's handover (the
//                 memory of earlier attempts), and its standing instructions with the profile's prompt. The PA's
//                 memory pages and claims are not injected into Build agents.
//
//   view(run)              {harness: <termhub memory view> | null, source, jarvis: {parts, chars} | null, note}
//   promptParts(text)      pure: the PROMPT.md's sections with their sizes
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

type Json = import('../types.ts').Json;
type Row = import('../repo/types.ts').Row;

const fs = require('fs');
const path = require('path');
const { config } = require('../config.ts');

const SECTIONS: Array<{ re: RegExp; what: string; kind: string }> = [
  { re: /^## The task\b/, what: 'the task', kind: 'task' },
  { re: /^## Context\b/, what: 'the Plan card (summary and detail)', kind: 'card' },
  { re: /^## Where you work\b/, what: 'where it works (folder, branch)', kind: 'where' },
  { re: /^## You continue earlier work\b/, what: 'the Loop\'s handover (earlier attempts, what failed)', kind: 'handover' },
];

/** Pure: the sections of a Build prompt with their sizes; everything else is Jarvis's instructions and the profile's prompt. */
function promptParts(text: string): Json {
  const s = String(text || '');
  const lines = s.split('\n');
  const parts: Json[] = [];
  let cur: Json = { what: 'Jarvis\'s instructions and the profile\'s prompt', kind: 'instructions', chars: 0 };
  const other = cur;
  for (const line of lines) {
    if (/^## /.test(line)) {
      const hit = SECTIONS.find((x) => x.re.test(line));
      if (hit) {
        cur = parts.find((p) => p.kind === hit.kind) || { what: hit.what, kind: hit.kind, chars: 0 };
        if (!parts.includes(cur)) parts.push(cur);
      } else cur = other;
    }
    cur.chars += line.length + 1;
  }
  // A section that is only its heading (an empty Context) is not memory that reached the agent.
  const kept = parts.filter((p) => p.chars > 40 || p.kind === 'task');
  kept.push(other);
  for (const p of kept) p.tokens_est = Math.round(p.chars / 4);
  return { parts: kept, chars: s.length, tokens_est: Math.round(s.length / 4) };
}

/** A Build run's memory and skills: termhub's view of the harness side, the archive's after termhub forgot, and Jarvis's own part. */
async function view(run: Row): Promise<Json> {
  let harness: Json | null = null;
  let source: string | null = null;
  const v = await require('./coreFour.ts').view(run).catch(() => null);
  if (v?.memory) { harness = v.memory; source = 'termhub'; }
  if (!harness) {
    try {
      harness = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'build-runs', `run-${run.id}`, 'core-four', 'memory.json'), 'utf8'));
      source = 'archive';
    } catch { /* none kept */ }
  }
  let jarvis: Json | null = null;
  try { jarvis = promptParts(fs.readFileSync(path.join(config.worktreesRoot, `build-${run.id}.PROMPT.md`), 'utf8')); } catch { /* the prompt file is gone */ }
  return {
    harness, source, jarvis,
    note: harness ? null : 'termhub has no memory view for this run (an older termhub, the session is over 30 days old, or nothing was recorded yet)',
  };
}

module.exports = { view, promptParts };
