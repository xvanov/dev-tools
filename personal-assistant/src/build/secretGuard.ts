'use strict';

// The secrets guard on Build runs (PLAN.md D41): a Build agent must not READ the contents of `.env` files,
// private keys and credential files into its conversation, while the programs it runs (tests, scripts,
// `npm run`, `node --env-file`, dotenv in app code) still load them as usual. On by default for every Build
// run, both harnesses; a profile opts out with `secretGuard: off`.
//
// It is a guard against an agent reading a secret by accident or habit, NOT a sandbox: a program the agent
// writes and runs can still print a variable it loaded, and a command can name a file in a way no pattern
// sees (`cat $(printf '\x2eenv')`). It catches the usual ways in (the read tools, cat/grep/sed/…, copies,
// uploads, `source .env && env`, `bash -c "…"`, `find … -exec cat`, `git show :.env`, `/proc/*/environ`).
//
//   isSecretPath(p)          a path that holds secrets: .env, .env.<x> (but .env.example/.sample/.template/
//                            .dist/.defaults/.schema), *.env, .envrc, private keys (id_rsa…, *.pem, *.key,
//                            *.p12/.pfx/.kdbx/.jks/.keystore/.ppk), credential files (credentials.json,
//                            .credentials.json, .git-credentials, .netrc, .npmrc, .pypirc, .pgpass, opencode's
//                            auth.json), anything under ~/.ssh (but *.pub, known_hosts, config), ~/.aws, ~/.gnupg,
//                            ~/.config/gh, the PA's env backups (env.before-*), /proc/<pid>/environ
//   checkBash(command)       null, or {reason} when the shell line would print a secret file (see the rules below)
//   checkTool(tool, input)   null, or {reason}: Claude Code's and opencode's tool names (Read/read, Grep/grep,
//                            Bash/bash, NotebookRead, PowerShell)
//   claudeDenyRules()        the Read() deny rules the run's Claude settings file carries (the hook covers the rest)
//   claudeHooks(cmd)         the PreToolUse hook entry for that settings file
//   opencodeReadRules()      opencode's `permission.read` patterns (the plugin covers the rest)
//
// Run as `node secretGuard.ts --claude-hook`, it is Claude Code's PreToolUse hook: the tool call as JSON on
// stdin; a refusal is exit code 2 with the reason on stderr (the model sees it). Any error lets the call through:
// the guard must never stop an agent for a bug of its own (it is not the last line of defence; nothing here is).
// The opencode side is opencode-secret-guard.mjs, a plugin that calls checkTool.
//
// Self-contained on purpose (node:path only): the hook starts once per tool call, and the opencode plugin
// loads this file in opencode's own runtime.
//
// Strict TypeScript (plan 4.1): erasable syntax, CommonJS (docs/native/JARVISD.md).

const nodePath: typeof import('node:path') = require('path');

type Verdict = { reason: string } | null;

// ------------------------------------------------------------------ paths ----

/** `.env.<suffix>` files that hold no secrets by convention: an agent may read them to learn the variable names. */
const ENV_TEMPLATES = ['example', 'sample', 'template', 'dist', 'defaults', 'schema', 'example.local'];
const KEY_EXT = /\.(pem|key|p12|pfx|kdbx|jks|keystore|ppk)$/i;
const CRED_NAMES = ['credentials.json', '.credentials.json', '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc', '.pgpass', '.envrc'];
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg'];

/** Pure: whether a file name (no directories) is a secret file by its name alone. */
function isSecretName(base: string): boolean {
  const b = base.toLowerCase();
  if (b === '.env') return true;
  if (b.startsWith('.env.')) return !ENV_TEMPLATES.includes(b.slice(5));
  if (b.endsWith('.env') && b.length > 4) return true; // prod.env, local.env
  if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(b)) return true; // the .pub half is public
  if (/^env\.before-/.test(b)) return true; // the PA's env backups
  return CRED_NAMES.includes(b) || KEY_EXT.test(b);
}

/** Pure: whether a path (relative, absolute, `~/…`, backslashes) is a file whose contents are secret. */
function isSecretPath(p: unknown): boolean {
  let s = String(p ?? '').trim().replace(/^["']|["']$/g, '');
  if (!s) return false;
  s = s.replace(/^file:\/\//i, '').replace(/^@/, '').replace(/\\/g, '/');
  const parts = s.split('/').filter((x) => x && x !== '.');
  const base = (parts[parts.length - 1] || '').toLowerCase();
  if (!base) return false;
  if (isSecretName(base)) return true;
  const lower = parts.map((x) => x.toLowerCase());
  if (lower.length >= 3 && lower[lower.length - 3] === 'proc' && base === 'environ') return true;
  if (lower.length >= 2 && lower[lower.length - 2] === 'opencode' && base === 'auth.json') return true;
  for (let i = 0; i < lower.length - 1; i++) {
    const seg = lower[i] as string;
    if (seg === '.ssh') return !(base.endsWith('.pub') || base === 'known_hosts' || base === 'known_hosts.old' || base === 'config');
    if (SECRET_DIRS.includes(seg)) return true;
    if (seg === '.config' && lower[i + 1] === 'gh') return true;
  }
  return false;
}

/** Names a glob is tried on: a glob that would pick any of them out may pick a secret file. */
const SAMPLES = ['.env', '.env.local', '.env.production', 'prod.env', '.envrc', 'id_rsa', 'id_ed25519', 'server.pem', 'tls.key', 'credentials.json', '.git-credentials', '.netrc', '.npmrc'];

/** Pure: whether a word is a shell glob (or a Grep/Glob pattern) that may match a secret file's name. */
function globMaySelectSecret(g: unknown): boolean {
  const s = String(g ?? '').trim();
  if (!s || !/[*?[{]/.test(s) || s.startsWith('!')) return false;
  const norm = s.replace(/\\/g, '/');
  if (norm.split('/').some((seg) => SECRET_DIRS.includes(seg.toLowerCase()))) return true;
  const last = norm.split('/').pop() || '';
  let re = '';
  for (let i = 0; i < last.length; i++) {
    const c = last[i] as string;
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const j = last.indexOf(']', i + 1);
      if (j < 0) return true;
      re += `[${last.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = j;
    } else if (c === '{') re += '(';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|\\]/g, '\\$&');
  }
  try {
    const rx = new RegExp(`^(?:${re})$`, 'i');
    return SAMPLES.some((n) => rx.test(n));
  } catch {
    return true;
  }
}

/** Pure: a shell word (or a piece of one: `--env-file=.env`, `HEAD:.env`, `@.env`, `file=@.env`) that names a secret file. */
function wordIsSecret(w: string): boolean {
  if (isSecretPath(w) || globMaySelectSecret(w)) return true;
  // Values after = : @ and commas: `--data-binary=@.env`, `git show HEAD:.env`, `-F f=@id_rsa`, `a,b,.env`.
  return w.split(/[=:,]/).slice(1).some((x) => x && (isSecretPath(x) || globMaySelectSecret(x)));
}

/**
 * Pure: whether free text (inline code: `node -e "…"`, `python -c "…"`) names a secret file. `process.env.X` and
 * `import.meta.env` are not files: `.env` must stand alone (start of text, or after a quote, slash, space…).
 */
function mentionsSecret(text: string): boolean {
  const t = String(text || '');
  const env = /(^|[^\w.$-])\.env(\.[\w.-]+)?(?![\w-])/g;
  let m: RegExpExecArray | null;
  while ((m = env.exec(t))) {
    const suffix = (m[2] || '').slice(1).toLowerCase();
    if (!suffix || !ENV_TEMPLATES.includes(suffix)) return true;
  }
  return /(^|[^\w-])(id_(rsa|dsa|ecdsa|ed25519)(?![\w.])|[\w.-]+\.(pem|key|p12|pfx|kdbx)\b|\.?credentials\.json|\.git-credentials|\.netrc|\.npmrc|\.pgpass|\.envrc|\.ssh\/|\.aws\/|\.gnupg\/|\.config\/gh\/|\/environ\b|opencode\/auth\.json)/i.test(t);
}

// ------------------------------------------------------------------ shell ----

interface Word { text: string; quoted: boolean }
interface Segment { words: Word[]; inFiles: string[]; subst?: boolean }

/**
 * Pure: a shell line as segments (split on && || ; | & newlines, `$(`, `(`, `)` and backticks), each with its
 * words (quotes removed) and the files it reads with `<`. Here-doc bodies are not parsed; `>` targets are dropped.
 */
function segments(line: string): Segment[] {
  const out: Segment[] = [];
  let cur: Segment = { words: [], inFiles: [] };
  let word = '';
  let inWord = false;
  let quoted = false;
  let redirect: '<' | '>' | null = null;
  const endWord = () => {
    if (!inWord) return;
    if (redirect === '<') cur.inFiles.push(word);
    else if (redirect !== '>') cur.words.push({ text: word, quoted });
    redirect = null;
    word = '';
    inWord = false;
    quoted = false;
  };
  const endSeg = () => {
    endWord();
    redirect = null;
    if (cur.words.length || cur.inFiles.length) out.push(cur);
    cur = { words: [], inFiles: [] };
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "'") {
      const j = line.indexOf("'", i + 1);
      word += j < 0 ? line.slice(i + 1) : line.slice(i + 1, j);
      inWord = true; quoted = true;
      i = j < 0 ? line.length : j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') { if (line[j] === '\\') j++; j++; }
      word += line.slice(i + 1, j).replace(/\\(.)/g, '$1');
      inWord = true; quoted = true;
      i = j;
    } else if (c === '\\' && i + 1 < line.length) {
      if (line[i + 1] === '\n') { i++; continue; }
      word += line[i + 1]; inWord = true; i++;
    } else if (/\s/.test(c) && c !== '\n') {
      endWord();
    } else if (c === '`') {
      endWord(); if (cur.words.length) cur.subst = true; endSeg();
    } else if (c === '\n' || c === ';' || c === '(' || c === ')') {
      endSeg();
    } else if (c === '&' || c === '|') {
      if (c === '&' && line[i + 1] === '>') { endWord(); redirect = '>'; i++; continue; }
      if (line[i + 1] === c) i++;
      endSeg();
    } else if (c === '$' && line[i + 1] === '(') {
      endWord(); if (cur.words.length) cur.subst = true; endSeg(); i++;
    } else if (c === '<') {
      if (line[i + 1] === '<') { endWord(); while (line[i + 1] === '<' || line[i + 1] === '-') i++; continue; } // here-doc / here-string: its delimiter is a word
      if (line[i + 1] === '(') { endSeg(); i++; continue; } // process substitution
      endWord(); redirect = '<';
    } else if (c === '>') {
      if (/^\d+$/.test(word) && inWord) { word = ''; inWord = false; }
      endWord();
      if (line[i + 1] === '>') i++;
      if (line[i + 1] === '&') { i++; while (/\d|-/.test(line[i + 1] || '')) i++; continue; } // 2>&1
      redirect = '>';
    } else {
      word += c; inWord = true;
    }
  }
  endSeg();
  return out;
}

// What prints a file's contents (or copies, archives or sends it somewhere it can be read).
const READERS = new Set(['cat', 'tac', 'nl', 'head', 'tail', 'less', 'more', 'most', 'pg', 'bat', 'batcat', 'view', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'ed', 'ex', 'micro',
  'grep', 'egrep', 'fgrep', 'zgrep', 'zcat', 'rg', 'ag', 'ack', 'sed', 'awk', 'gawk', 'mawk', 'nawk', 'cut', 'sort', 'uniq', 'strings', 'base64', 'base32', 'basenc', 'xxd', 'od', 'hexdump', 'hd',
  'diff', 'colordiff', 'cmp', 'comm', 'paste', 'fold', 'fmt', 'rev', 'tr', 'join', 'column', 'expand', 'unexpand', 'pr', 'look', 'jq', 'yq', 'dd', 'iconv', 'openssl', 'gpg',
  'type', 'get-content', 'gc', 'select-string', 'sls', 'format-hex', 'more.com', 'findstr']);
const COPIERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'scp', 'sftp', 'copy', 'copy-item', 'move-item', 'robocopy', 'xcopy']);
const ARCHIVERS = new Set(['tar', 'zip', 'gzip', 'gunzip', 'bzip2', 'xz', '7z', 'zstd']);
const SENDERS = new Set(['curl', 'wget', 'nc', 'ncat', 'netcat', 'socat', 'http', 'https', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm']);
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python2', 'python3', 'py', 'ruby', 'perl', 'php', 'lua', 'rscript', 'tsx', 'ts-node']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd']);
const INLINE = new Set(['-e', '-p', '-pe', '-ne', '-E', '--eval', '--print', '-c', '-r', '--command', '-command', '/c']);
const LOADERS = new Set(['dotenv', 'dotenvx', 'env-cmd', 'dotenv-cli']);
// Flags whose value a program loads itself (never printed): `node --env-file=.env`, `docker run --env-file .env`.
const ENV_FILE_FLAGS = new Set(['--env-file', '--env-file-if-exists', '--envfile', '-f', '-e', '--env', '--file']);
const PREFIXES = new Set(['sudo', 'doas', 'command', 'builtin', 'exec', 'time', 'nice', 'nohup', 'stdbuf', 'unbuffer', 'then', 'do', 'else', 'if', 'while', 'until', '!', '{', 'xargs', 'timeout', 'env', 'call', '&']);

const GREPS = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'select-string', 'sls', 'findstr']);
// grep/rg flags that take the next word as their value.
const GREP_VALUE = /^(-[ABCmefgtTdDM]|--(regexp|file|glob|iglob|type|type-not|max-count|context|after-context|before-context|exclude|exclude-dir|include|ignore-file|pre|pre-glob|replace|max-depth|encoding|path-separator|sort|sortr|threads|max-filesize))$/;

/** Pure: a grep/rg command's file arguments (its pattern and flag values left out), and whether it excludes .env files. */
function grepArgs(texts: string[]): { files: string[]; excludesEnv: boolean } {
  const files: string[] = [];
  let pattern = !texts.some((t) => /^(-e|-f|--regexp|--file)(=|$)/.test(t));
  let excludesEnv = false;
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i] as string;
    if (t === '--') { pattern = pattern && i + 1 < texts.length; continue; }
    if (t.startsWith('-')) {
      const flag = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
      const val = t.includes('=') ? t.slice(t.indexOf('=') + 1) : GREP_VALUE.test(t) ? String(texts[i + 1] ?? '') : null;
      if (/^(--exclude|--exclude-dir|-g|--glob|--iglob)$/.test(flag) && val != null && /env/i.test(val) && (flag.startsWith('--exclude') || val.startsWith('!'))) excludesEnv = true;
      if (!t.includes('=') && GREP_VALUE.test(t)) i++;
      continue;
    }
    if (pattern) { pattern = false; continue; }
    files.push(t);
  }
  return { files, excludesEnv };
}

const base = (w: string): string => nodePath.basename(String(w).replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');

/** Pure: the segment's command word and its arguments, after `VAR=x`, sudo/env/xargs/timeout prefixes. `viaXargs`: the arguments come from stdin. */
function commandOf(words: Word[]): { cmd: string; args: Word[]; viaXargs: boolean } {
  let i = 0;
  let viaXargs = false;
  while (i < words.length) {
    const w = (words[i] as Word).text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    const b = base(w);
    if (!PREFIXES.has(b)) break;
    if (b === 'xargs') viaXargs = true;
    // `env` alone (or with only flags and VAR=x) prints the environment: it is the command, not a prefix.
    if (b === 'env' && words.slice(i + 1).every((x) => x.text.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(x.text))) break;
    i++;
    // The prefix's own flags (and timeout's duration): `xargs -0 -n1 cat`, `env -i FOO=1 cmd`, `timeout 60 cmd`.
    while (i < words.length && (/^-/.test((words[i] as Word).text) || (b === 'timeout' && /^\d/.test((words[i] as Word).text)))) {
      const f = (words[i] as Word).text;
      i++;
      if (b === 'xargs' && /^-[IdEaLnPs]$/.test(f)) i++; // a flag that takes a value
    }
  }
  const first = words[i];
  return { cmd: first ? base(first.text) : '', args: words.slice(i + 1), viaXargs };
}

const deny = (why: string): Verdict => ({
  reason: `Blocked by Jarvis's secrets guard: ${why}. Build agents may not read secret files (.env, keys, credentials) into the conversation. Programs you run can still load them: run the tests, \`npm run …\`, \`node --env-file=.env …\`, or \`set -a; . ./.env; set +a; <command>\`. To see which variables exist, read .env.example, or use \`grep -c '^NAME=' .env\` / \`test -f .env\`. If you truly need a value, ask the owner with \`pa run ask\`.`,
});

/** Pure: does this segment print the environment (`env`, `printenv`, `set`, `export -p`, `declare -p`, `echo $X`)? */
function printsEnv(cmd: string, args: Word[]): boolean {
  const a = args.map((w) => w.text);
  if (cmd === 'printenv' || cmd === 'compgen' || cmd === 'get-childitem' && a.some((x) => /^env:/i.test(x))) return true;
  if (cmd === 'env') return a.every((x) => x.startsWith('-') || /^[A-Za-z_]\w*=/.test(x));
  if (cmd === 'set') return a.length === 0;
  if (cmd === 'export' || cmd === 'declare' || cmd === 'typeset') return a.length === 0 || a.some((x) => /^-[a-z]*p/.test(x));
  if (cmd === 'echo' || cmd === 'printf' || cmd === 'write-output' || cmd === 'write-host') return a.some((x) => /\$/.test(x));
  if (cmd === 'ps') return a.some((x) => !x.startsWith('-') && /^[a-z]*e[a-z]*$/i.test(x)); // BSD `ps e`/`ps auxe`: each process's environment
  return false;
}

/**
 * Pure: whether a shell line would print a secret file's contents. Each segment's command decides:
 *   readers (cat, head, grep, sed, awk, base64, xxd, jq …)  naming a secret file, as an argument, a glob or `< file`;
 *                         grep/rg with -q, -c, -l or -L (a count or a name, not the line) are allowed
 *   grep -r (and rg --hidden / -uu)  reads every .env in the tree unless it excludes them (--exclude='.env*', -g '!.env*')
 *   copiers (cp, mv, ln, rsync, scp …)  a secret file as a source (copying a template TO .env is fine)
 *   archivers and senders (tar, zip, curl -d @.env …)  any secret file named
 *   interpreters (node, python …)  inline code (-e/-c) that names one, or one as a script argument
 *                         (`--env-file=.env` is a program loading it: allowed)
 *   shells: `bash -c "…"` and `eval "…"` are checked as lines of their own
 *   `source .env` / `. .env` is allowed unless the line also prints the environment (env, printenv, set, echo $X)
 *   git show/diff/log/blame/grep/cat-file/archive naming one; `docker compose config` (prints resolved values);
 *   dotenv CLIs with get/-p/print; `find … -exec <reader>` and `xargs <reader>` on a line that names one
 */
function checkBash(command: unknown, opts: CheckOpts = {}, depth = 0): Verdict {
  const line = String(command ?? '');
  if (!line.trim() || depth > 3) return null;
  let cwd = opts.cwd || null;
  const findSecret = opts.findSecret || null;
  const segs = segments(line);
  const lineNames = segs.some((s) => s.inFiles.some(wordIsSecret) || s.words.some((w) => wordIsSecret(w.text))) || mentionsSecret(line);
  let loads = false;
  let prints = false;
  for (const s of segs) {
    if (s.inFiles.some(wordIsSecret)) return deny(`it reads ${s.inFiles.find(wordIsSecret)} with <`);
    const { cmd, args, viaXargs } = commandOf(s.words);
    if (!cmd) continue;
    const texts = args.map((w) => w.text);
    if (cmd === 'cd' || cmd === 'pushd') { if (cwd && texts[0] && !texts[0].startsWith('-')) cwd = nodePath.resolve(cwd, texts[0].replace(/^~(?=\/|$)/, process.env.HOME || '~')); continue; }
    const secret = texts.find(wordIsSecret) || null;
    if (printsEnv(cmd, args)) prints = true;
    if (cmd === 'ps' && texts.some((x) => !x.startsWith('-') && /^[a-z]*e[a-z]*$/i.test(x))) return deny('ps e prints every process\'s environment');
    if (s.subst && (READERS.has(cmd) || GREPS.has(cmd)) && lineNames) return deny(`${cmd} $(…) on a line that names a secret file`);
    if (cmd === 'source' || cmd === '.') { if (secret) loads = true; continue; }
    if (cmd === 'eval') { const v = checkBash(texts.join(' '), { ...opts, ...(cwd ? { cwd } : {}) }, depth + 1); if (v) return v; continue; }
    if (SHELLS.has(cmd)) {
      const c = texts.findIndex((t) => INLINE.has(t.toLowerCase()) || /^-[a-z]*c$/.test(t));
      if (c >= 0) { const v = checkBash(texts.slice(c + 1).join(' '), { ...opts, ...(cwd ? { cwd } : {}) }, depth + 1); if (v) return v; continue; }
      if (secret) return deny(`${cmd} ${secret}`);
      continue;
    }
    if (viaXargs && READERS.has(cmd) && lineNames) return deny(`xargs ${cmd} on a line that names a secret file`);
    if (cmd === 'find' || cmd === 'fd') {
      const ex = texts.findIndex((t) => /^-(exec|execdir|ok|okdir|x|X)$|^--exec(-batch)?$/.test(t));
      if (ex >= 0 && READERS.has(base(texts[ex + 1] || '')) && lineNames) return deny(`${cmd} … ${texts[ex]} ${texts[ex + 1]} on secret files`);
      continue;
    }
    if (GREPS.has(cmd)) {
      const g = grepArgs(texts);
      const quiet = texts.some((t) => /^--(quiet|silent|count|files-with(out)?-match(es)?|files)$/.test(t) || (/^-[A-Za-z]*[qclL][A-Za-z]*$/.test(t) && !/^-[A-Za-z]*o/.test(t)));
      const gs = g.files.find(wordIsSecret) || null;
      if (gs && !quiet) return deny(`${cmd} on ${gs} would print its lines`);
      const grepR = cmd !== 'rg' && cmd !== 'ag' && texts.some((t) => /^--(recursive|dereference-recursive)$|^--directories=recurse$/.test(t) || /^-[A-Za-z]*[rR][A-Za-z]*$/.test(t));
      const rgHidden = (cmd === 'rg' || cmd === 'ag') && texts.some((t) => /^--hidden$|^-[A-Za-z]*u{2,}[A-Za-z]*$|^--no-ignore-dot$|^-\.$/.test(t) || (cmd === 'ag' && /^(-a|--all-text|--unrestricted|-U)$/.test(t)));
      // A recursive search reads every file in its trees: refused only when one of them holds a secret file (a fresh
      // worktree has none: .env files are not committed). Without a file system to look at (the pure check), refused.
      if ((grepR || rgHidden) && !quiet && !g.excludesEnv) {
        const roots = g.files.length ? g.files : ['.'];
        const found = findSecret ? findSecret(roots, cwd) : roots[0];
        if (found) return deny(`${cmd} ${grepR ? '-r' : '--hidden'} would read ${found === roots[0] && !findSecret ? 'any .env file in the tree' : found} (add --exclude='.env*' to grep, or use plain \`rg\`, which skips hidden files)`);
      }
      continue;
    }
    if (cmd === 'cut' && secret && texts.some((t) => /^-d=?$|^-d=|^--delimiter/.test(t)) && texts.some((t) => /^-f=?1$|^--fields=1$/.test(t) || t === '1')) continue; // `cut -d= -f1 .env`: the names only
    if (READERS.has(cmd)) { if (secret) return deny(`${cmd} ${secret} would print it`); continue; }
    if (COPIERS.has(cmd)) {
      const pos = texts.filter((t) => !t.startsWith('-'));
      const src = pos.slice(0, -1).find(wordIsSecret) || (pos.length === 1 && wordIsSecret(pos[0] as string) ? pos[0] : null);
      if (src) return deny(`${cmd} ${src} copies a secret file where it can be read`);
      continue;
    }
    if (ARCHIVERS.has(cmd) || SENDERS.has(cmd)) { if (secret) return deny(`${cmd} with ${secret}`); continue; }
    if (cmd === 'git') {
      const sub = texts.find((t) => !t.startsWith('-')) || '';
      if (secret && /^(show|diff|log|blame|annotate|grep|cat-file|archive|stash|format-patch|whatchanged)$/.test(sub)) return deny(`git ${sub} on ${secret}`);
      continue;
    }
    if ((cmd === 'docker' || cmd === 'docker-compose' || cmd === 'podman') && texts.includes('config') && (cmd === 'docker-compose' || texts.includes('compose'))) return deny(`${cmd} compose config prints the values .env sets`);
    if (cmd === 'secret-tool' && /^(lookup|search)$/.test(texts[0] || '')) return deny('secret-tool lookup prints a secret from the keyring');
    if (LOADERS.has(cmd) || (cmd === 'npx' && LOADERS.has(base(texts[0] || '')))) {
      if (texts.some((t) => /^(get|decrypt|-p|--print|printenv|env|set|ls)$/.test(t))) return deny(`${cmd} ${texts.join(' ').slice(0, 60)} prints loaded values`);
      continue;
    }
    if (INTERPRETERS.has(cmd)) {
      const inl = texts.findIndex((t) => INLINE.has(t) || /^--(eval|print)=/.test(t));
      if (inl >= 0 && (mentionsSecret(texts.slice(inl).join(' ')) || (secret && lineNames && texts.slice(inl + 1).some((t) => /environ|process\.env|getenv|ENV\[|\$_ENV|Deno\.env|Bun\.env/i.test(t))))) return deny(`${cmd} inline code that reads a secret file`);
      // A secret as a script argument (`python show.py .env`); a loader flag's value (`--env-file=.env`, `--env-file .env`) is the program's own.
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i] as string;
        if (!wordIsSecret(t)) continue;
        const flag = t.includes('=') ? t.slice(0, t.indexOf('=')) : null;
        if (flag && ENV_FILE_FLAGS.has(flag.toLowerCase())) continue;
        if (!flag && ENV_FILE_FLAGS.has(String(texts[i - 1] || '').toLowerCase())) continue;
        if (inl >= 0 && i > inl) return deny(`${cmd} inline code that reads ${t}`);
        if (inl < 0) return deny(`${cmd} given ${t} as an argument`);
      }
    }
  }
  if (loads && prints) return deny('the line loads a secret file and prints the environment');
  return null;
}

interface CheckOpts {
  /** The shell's directory (`cd` in the line moves it). */
  cwd?: string;
  /** A secret file under these trees (relative to cwd), or null: lets a recursive grep through when there is none. */
  findSecret?: (roots: string[], cwd: string | null) => string | null;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'target', '.venv', 'venv', '__pycache__', '.next', '.turbo', '.cache']);

/**
 * A secret file (isSecretPath) under the trees, walked breadth first without following links, skipping
 * node_modules, .git and build caches; the first one found, else null. A tree too big to finish (20 000 entries)
 * counts as holding one: the agent is told to exclude .env files instead.
 */
function findSecretFile(roots: string[], cwd: string | null, limit = 20_000): string | null {
  const fs = require('fs');
  let seen = 0;
  for (const r of roots) {
    const start = nodePath.resolve(cwd || process.cwd(), r.replace(/^~(?=\/|$)/, process.env.HOME || '~'));
    let st: { isDirectory(): boolean } | null = null;
    try { st = fs.lstatSync(start); } catch { continue; }
    if (!st || !st.isDirectory()) { if (isSecretPath(start)) return r; continue; }
    const queue = [start];
    while (queue.length) {
      const dir = queue.shift() as string;
      let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }> = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (++seen > limit) return `${r} (too big to check)`;
        const full = nodePath.join(dir, e.name);
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) queue.push(full); continue; }
        if (isSecretPath(full)) return (nodePath.relative(cwd || process.cwd(), full) || full).split(nodePath.sep).join('/'); // one form on Windows too
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------ tools ----

/**
 * Pure: a tool call (Claude Code's names or opencode's) → null, or {reason}. Read/NotebookRead: the file; Grep: its
 * path and glob; Glob lists names only (not contents): allowed; Bash/PowerShell: checkBash.
 */
function checkTool(tool: unknown, input: unknown, opts: CheckOpts = {}): Verdict {
  const t = String(tool ?? '').toLowerCase();
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const file = i.file_path ?? i.filePath ?? i.notebook_path ?? i.path;
  if (t === 'read' || t === 'notebookread' || t === 'view') {
    if (isSecretPath(file)) return deny(`${tool} of ${String(file)}`);
    return null;
  }
  if (t === 'grep' || t === 'search') {
    if (isSecretPath(i.path)) return deny(`${tool} in ${String(i.path)}`);
    for (const k of ['glob', 'include']) if (i[k] != null && (isSecretPath(i[k]) || globMaySelectSecret(i[k]))) return deny(`${tool} over ${String(i[k])}`);
    return null;
  }
  if (t === 'bash' || t === 'powershell' || t === 'shell') return checkBash(i.command, opts);
  return null;
}

// ------------------------------------------------------------- harnesses ----

/** The Read() deny rules for the run's Claude settings file. `//` is an absolute pattern: any folder, inside the worktree or not. */
function claudeDenyRules(): string[] {
  const names = ['.env', '.env.local', '.env.*.local', '.env.production', '.env.prod', '.env.development', '.env.dev', '.env.test', '.env.staging', '.envrc', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'credentials.json', '.credentials.json', '.git-credentials', '.netrc', '.npmrc', '.pgpass', '.pypirc'];
  return [...names.map((n) => `Read(//**/${n})`), 'Read(~/.aws/**)', 'Read(~/.gnupg/**)', 'Read(~/.config/gh/**)', 'Read(~/.ssh/id_*)'];
}

/** The PreToolUse hook for the run's Claude settings file: this file as `--claude-hook`, on every tool that reads. */
function claudeHooks(nodeCmd = 'node'): Record<string, unknown> {
  const file = __filename.replace(/\\/g, '/');
  return { PreToolUse: [{ matcher: 'Bash|Read|Grep|NotebookRead|PowerShell', hooks: [{ type: 'command', command: `${nodeCmd} "${file}" --claude-hook`, timeout: 10 }] }] };
}

/** opencode's `permission.read` patterns: the last match wins, so the templates come after the denies. */
function opencodeReadRules(): Record<string, string> {
  const out: Record<string, string> = { '*': 'allow' };
  for (const p of ['*.env', '*.env.*', '*.envrc', '*.pem', '*.key', '*.p12', '*.pfx', '*id_rsa', '*id_dsa', '*id_ecdsa', '*id_ed25519', '*credentials.json', '*.git-credentials', '*.netrc', '*.npmrc', '*.pgpass', '*/.aws/*', '*/.gnupg/*', '*/.config/gh/*']) out[p] = 'deny';
  for (const x of ENV_TEMPLATES) out[`*.env.${x}`] = 'allow';
  return out;
}

/** The opencode plugin's file URL (opencode-secret-guard.mjs, next to this file). */
function opencodePlugin(): string {
  return `file://${nodePath.join(__dirname, 'opencode-secret-guard.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`;
}

// ------------------------------------------------------------- the hook ----

/** Claude Code's PreToolUse hook: stdin {tool_name, tool_input}; exit 2 + reason on stderr refuses the call. */
function runHook(): void {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d: string) => { buf += d; });
  process.stdin.on('end', () => {
    try {
      const ev = JSON.parse(buf || '{}');
      const v = checkTool(ev.tool_name, ev.tool_input, { cwd: ev.cwd || process.cwd(), findSecret: findSecretFile });
      if (v) {
        process.stderr.write(v.reason);
        process.exit(2);
      }
    } catch { /* a guard bug never blocks the agent */ }
    process.exit(0);
  });
}

if (require.main === module && process.argv.includes('--claude-hook')) runHook();

module.exports = { findSecretFile, isSecretPath, isSecretName, globMaySelectSecret, mentionsSecret, segments, commandOf, checkBash, checkTool, claudeDenyRules, claudeHooks, opencodeReadRules, opencodePlugin, ENV_TEMPLATES };
