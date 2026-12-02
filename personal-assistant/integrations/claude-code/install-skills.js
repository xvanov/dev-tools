#!/usr/bin/env node
'use strict';

// Installs this repo's Claude Code skills (integrations/claude-code/skills/<name>/SKILL.md) into the user's skill
// folder, ~/.claude/skills/<name>/SKILL.md, where Claude Code finds them in every session, and opencode too (it reads
// ~/.claude/skills as well). {{pa}} in a skill becomes this checkout's pa command, so the skill works from any folder.
//
//   node personal-assistant/integrations/claude-code/install-skills.js [--dry-run] [--dir <skills folder>]
//
// Re-running updates the files (a skill installed here is overwritten; any other skill is left alone).

const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const at = args.indexOf('--dir');
const dest = at >= 0 && args[at + 1] ? path.resolve(args[at + 1]) : path.join(os.homedir(), '.claude', 'skills');
const src = path.join(__dirname, 'skills');
const pa = `node "${path.resolve(__dirname, '..', '..', 'bin', 'pa.js')}"`;

/** Pure: a skill's text with this checkout's pa command in it. */
function render(text, paCmd = pa) {
  return text.replace(/\{\{pa\}\}/g, paCmd);
}

function main() {
  for (const name of fs.readdirSync(src)) {
    const file = path.join(src, name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const out = path.join(dest, name, 'SKILL.md');
    if (dry) { console.log(`would write ${out}`); continue; }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, render(fs.readFileSync(file, 'utf8')), 'utf8');
    console.log(`installed ${name} -> ${out}`);
  }
}

if (require.main === module) main();
module.exports = { render };
