#!/usr/bin/env node
'use strict';

// Installs this repo's Claude Code skills (integrations/claude-code/skills/<name>/SKILL.md) into the user's skill
// folder, ~/.claude/skills/<name>/SKILL.md, where Claude Code finds them in every session, and opencode too (it reads
// ~/.claude/skills as well). {{pa}} in a skill becomes this checkout's pa command, so the skill works from any folder.
//
//   node personal-assistant/integrations/claude-code/install-skills.js [--dry-run | --check] [--dir <skills folder>]
//
// --check writes nothing: exit 0 when every skill is installed as this checkout would write it, 1 when one is missing
// or differs (install.ps1 asks it first, so an installed machine sees nothing to do).
// Re-running updates the files (a skill installed here is overwritten; any other skill is left alone).
// Run by bootstrap/pi-setup.sh (SKIP_SKILLS=1 skips it) and the root install.ps1 (-SkipSkills).

const fs = require('fs');
const os = require('os');
const path = require('path');

const src = path.join(__dirname, 'skills');
const pa = `node "${path.resolve(__dirname, '..', '..', 'bin', 'pa.js')}"`;

/** Pure: a skill's text with this checkout's pa command in it. */
function render(text, paCmd = pa) {
  return text.replace(/\{\{pa\}\}/g, paCmd);
}

/** Each skill this checkout ships: its name, where it goes under `dest`, the text it gets, and whether that is there now. */
function plan(dest, from = src, paCmd = pa) {
  const out = [];
  for (const name of fs.readdirSync(from).sort()) {
    const file = path.join(from, name, 'SKILL.md');
    if (!fs.existsSync(file)) continue;
    const to = path.join(dest, name, 'SKILL.md');
    const text = render(fs.readFileSync(file, 'utf8'), paCmd);
    let have = null;
    try { have = fs.readFileSync(to, 'utf8'); } catch { /* not installed */ }
    out.push({ name, to, text, current: have === text });
  }
  return out;
}

function main(argv = process.argv.slice(2)) {
  const at = argv.indexOf('--dir');
  const dest = at >= 0 && argv[at + 1] ? path.resolve(argv[at + 1]) : path.join(os.homedir(), '.claude', 'skills');
  const skills = plan(dest);
  if (argv.includes('--check')) {
    const stale = skills.filter((s) => !s.current);
    for (const s of stale) console.log(`${s.name}: ${fs.existsSync(s.to) ? 'differs from this checkout' : 'not installed'} (${s.to})`);
    if (!stale.length) console.log(`${skills.length} skill(s) up to date in ${dest}`);
    return stale.length ? 1 : 0;
  }
  for (const s of skills) {
    if (argv.includes('--dry-run')) { console.log(`would write ${s.to}`); continue; }
    fs.mkdirSync(path.dirname(s.to), { recursive: true });
    fs.writeFileSync(s.to, s.text, 'utf8');
    console.log(`installed ${s.name} -> ${s.to}`);
  }
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { render, plan, main };
