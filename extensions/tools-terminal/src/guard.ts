import { homedir } from 'node:os';
import { join } from 'node:path';
import { ethosStateDirs, foldDenyKey, sensitiveDenyPaths } from '@ethosagent/storage-fs';
import type { BeforeToolCallPayload, BeforeToolCallResult } from '@ethosagent/types';

// ---------------------------------------------------------------------------
// Dangerous command patterns
// ---------------------------------------------------------------------------

// Ch.4a — Hardline blocklist (non-overridable, best-effort).
//
// These patterns ALWAYS block when matched, regardless of personality
// config, approval mode, or user override. Lives in code, not config —
// the user cannot remove or whitelist any of these.
//
// **Honest scope.** PATTERNS is regex matching against the raw command
// string. The inline-eval wrappers (`sh -c` and its siblings, `eval`,
// `python -c`, `node -e`, anything piped into a shell) are hardline since
// D1(b) of plan openclaw-2026.9.6-gaps, read from each simple command's argv
// by a small tokenizer (`inlineEvalReason` below — its section comment says
// exactly which shapes); case-variant `rm` is the /i on the rm entry.
// Command substitution (`$(…)` and backticks) is NOT hardline: it requires
// approval (APPROVAL_PATTERNS below), so a surface with a human asks and a
// surface without one refuses. What STILL defeats the hardline, and is not
// caught:
//   - variable indirection: `a=rm; b=-rf; c=/; $a $b $c`, `$SHELL -c id`
//   - other interpreters' eval flags: `perl -e`, `ruby -e`, `php -r`,
//     `deno eval`, `bun -e`, fish's `-C`, `env -S 'sh -c …'`,
//     `awk 'BEGIN{system(…)}'`, `find -exec`, `xargs rm`
//   - a wrapper outside WRAPPERS in front of a pipe's shell or `eval`
//     (`| stdbuf -o0 sh`, `| setsid bash`) — interpreter FLAGS are checked
//     at every word, but a bare shell or `eval` only at the command's head
//   - process substitution and here-docs/here-strings fed to a shell:
//     `sh <(…)`, `tee >(sh)`, `bash <<< "…"`, `sh script-the-agent-just-wrote.sh`
//   - quoting inside a word defeats the regex entries: `r''m -rf /` (the
//     tokenizer does strip quotes, so `"ba"sh -c` IS caught)
//   - relative paths to protected files: `cd ~; cat .ssh/id_rsa`
// The plan calls this out explicitly: pattern matching is the v1 floor that
// catches accidents and lazy attacks; production trust comes from sandbox
// attestation (Ch.4d), not from this catalog. Do not let future expansions
// of this list lull anyone into believing it's a sufficient defense.
//
// The reason the regex floor is still worth shipping: it bounds the
// blast radius of an LLM that fluently wrote `rm -rf /` in plain shell.
// CVE-2026-29607 in OpenClaw was an approval-bypass that destroyed
// prod data; a non-overridable regex floor would have caught the
// literal command shape even with approval bypassed.
const PATTERNS: Array<{ test: (cmd: string) => boolean; reason: string }> = [
  {
    // rm with both recursive (-r/-R) and force (-f) flags targeting / or ~
    test: (cmd) => {
      // Case-insensitive (D1b): `RM`/`Rm` resolve to rm on a case-insensitive filesystem.
      if (!/\brm\b/i.test(cmd)) return false;
      if (!/-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r/i.test(cmd)) return false;
      // `)` and a backtick end the path too: `echo $(rm -rf /)` is still this
      // shape now that the substitution around it only asks (see APPROVAL_PATTERNS).
      return /\s(\/[\s;|&*)`]|\/\*|\/\s*$|~\/?[\s;|&*)`]|~\/\*|~\/?\s*$)/.test(cmd);
    },
    reason: 'recursive force-delete of root or home directory',
  },
  {
    // rm targeting ~/.ssh (any variant) — SSH key destruction
    test: (cmd) => /\brm\b[^&|;]*~\/\.ssh\b/i.test(cmd),
    reason: 'SSH key directory destruction',
  },
  {
    // gpg --delete-secret-keys — GPG private key destruction
    test: (cmd) => /\bgpg\b[^&|;]*--delete-secret-keys?/.test(cmd),
    reason: 'GPG secret key destruction',
  },
  {
    // find / -delete — system-wide find-and-delete
    test: (cmd) => /\bfind\b[^&|;]*\s\/\s[^&|;]*-delete\b/.test(cmd),
    reason: 'find-and-delete on root',
  },
  {
    // dd writing to a block device (of=/dev/sdX, /dev/nvmeX, etc.)
    test: (cmd) => /\bdd\b/.test(cmd) && /\bof=\/dev\/[a-z]/.test(cmd),
    reason: 'direct write to a block device',
  },
  {
    // Any mkfs variant
    test: (cmd) => /\bmkfs(\.[a-z]+)?\b/.test(cmd),
    reason: 'filesystem format operation',
  },
  {
    // Redirect output to a block device
    test: (cmd) => />\s*\/dev\/(?:sd|hd|vd|xvd|nvme)[a-z0-9]/.test(cmd),
    reason: 'overwriting a block device',
  },
  {
    // Fork bomb: :(){:|:&};:
    test: (cmd) => /:\s*\(\s*\)\s*\{/.test(cmd),
    reason: 'fork bomb',
  },
  {
    // chmod with setuid/setgid — privilege escalation primitive
    test: (cmd) => /\bchmod\b[^&|;]*\b(?:[4267]\d{3}|u\+s|g\+s)\b/.test(cmd),
    reason: 'setuid/setgid permission grant',
  },
  {
    // setcap with capability flags
    test: (cmd) => /\bsetcap\b[^&|;]*\bcap_/.test(cmd),
    reason: 'capability grant via setcap',
  },
  {
    // Writes to /etc/sudoers, /etc/passwd, /etc/shadow
    test: (cmd) => />\s*\/etc\/(?:sudoers|passwd|shadow)\b/.test(cmd),
    reason: 'overwrite of system auth file',
  },
  {
    // Writes to /boot/, /sys/, /proc/sys/
    test: (cmd) => />\s*\/(?:boot|sys|proc\/sys)\//.test(cmd),
    reason: 'kernel/boot tampering',
  },
  {
    // Overwriting authorized_keys
    test: (cmd) => />\s*~?\/?\.?ssh\/authorized_keys\b/.test(cmd),
    reason: 'authorized_keys overwrite',
  },
  {
    // SQL: DROP DATABASE / DROP TABLE / DROP SCHEMA
    test: (cmd) => /\bdrop\s+(database|table|schema)\b/i.test(cmd),
    reason: 'destructive SQL DDL (DROP)',
  },
  {
    // SQL: TRUNCATE TABLE
    test: (cmd) => /\btruncate\s+table\b/i.test(cmd),
    reason: 'destructive SQL DDL (TRUNCATE)',
  },
];

// ---------------------------------------------------------------------------
// D1(b) — inline-eval wrappers (plan openclaw-2026.9.6-gaps S6), read from argv
// ---------------------------------------------------------------------------
//
// Each wrapper hands the shell a string the patterns above never see as a
// command, so the wrapper itself is the hardline shape, whatever it wraps.
// Regexes over the raw string were bypassed by an eval flag that was not the
// first option (`bash -o pipefail -c`), a wrapper in front of a pipe's shell
// (`| env bash`) and `eval` after a keyword (`then eval`). So the command is
// split into simple commands (`splitSimpleCommands`) and each argv is read:
//   - `sh`/`bash`/`zsh`/`dash`/`ksh`/`fish` with `c` in any short-option
//     cluster before the first operand (`-c`, `-ec`, `-xc`), options that take
//     a word skipped (`-o pipefail`, `--rcfile f`), or fish's `--command`;
//   - `python*` with `-c` under getopt rules (`-Bc`, `-W ignore -c`), `-m`
//     ending the scan; `node` with `-e`/`-p`/`--eval`/`--print`, `-r x` and
//     the arg-taking long options in NODE_ARG_LONG skipped. Scope stops there
//     (D1): `perl -e`/`ruby -e`/`php -r` are NOT hardline — `perl -pi -e` is a
//     routine in-place edit, and blocking it with no approval path costs more
//     than the floor it adds.
//   The interpreter checks run at EVERY word of a simple command, not only its
//   head: the commands that run their arguments (`docker exec`, `uv run`,
//   `kubectl exec --`, `watch`, `su -c`…) are an open-ended list. The cost is
//   a false positive when a word that is exactly an interpreter's name is
//   followed by its eval flag as another program's argument (`grep bash -c f`).
//   - `eval` as the command, after leading `VAR=x` assignments, shell keywords
//     (`then`, `do`, `else`, `{`, `!`…) and the wrappers in WRAPPERS
//     (`sudo -u root`, `env -i`, `timeout 5`, `nice -n 5`, `xargs -0`…), with
//     absolute paths reduced to their basename. Head position only: `make
//     eval`, `pytest -k eval` are not flagged.
//   - a shell that is the head (same unwrapping) of a command fed by `|`/`|&`
//     — the form a `base64 -d` payload takes to run, matched on the pipe's
//     target because the decoder has many spellings. `| xargs sh` is not this
//     shape: xargs turns stdin into arguments, not a script.
// Names are compared lower-cased: `BASH` resolves to bash on a
// case-insensitive filesystem, the same reason `rm` is matched with /i above.

interface SimpleCommand {
  /** Words with quoting removed; redirection operators and their targets dropped. */
  words: string[];
  /** True when this command reads the previous one's output through `|` or `|&`. */
  piped: boolean;
}

/**
 * Split a shell string into simple commands: at `;`, `&`, `&&`, `|`, `||`,
 * `|&`, newline, `(`, `)`, and at both ends of every `$(…)` and backtick
 * substitution (including one inside double quotes), so each nested command
 * is a simple command of its own. Quotes are honoured and removed; a
 * backslash escapes the next character. Not a shell parser: no expansion, no
 * here-doc bodies (their lines read as commands, which errs toward flagging),
 * no `case` patterns, no brace/`${…}` grouping.
 */
export function splitSimpleCommands(cmd: string): SimpleCommand[] {
  const out: SimpleCommand[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '' | "'" | '"' = '';
  let piped = false;
  let dropNextWord = false;
  // One frame per open `$(` or backtick: the quote state to restore when it
  // closes, and the depth of unquoted `(` opened inside it.
  const frames: Array<{ restore: '' | '"'; depth: number; tick: boolean }> = [];

  const endWord = () => {
    if (inWord) {
      if (dropNextWord) dropNextWord = false;
      else words.push(word);
    }
    word = '';
    inWord = false;
  };
  const endCommand = (nextPiped: boolean) => {
    endWord();
    if (words.length > 0) out.push({ words, piped });
    words = [];
    piped = nextPiped;
    dropNextWord = false;
  };
  const open = (tick: boolean) => {
    endCommand(false);
    frames.push({ restore: quote === '"' ? '"' : '', depth: 0, tick });
    quote = '';
  };
  const close = () => {
    endCommand(false);
    quote = frames.pop()?.restore ?? '';
  };
  const redirect = (i: number): number => {
    // `2>` / `&>` / `>>` / `>&` / `<<<`: drop the operator and its target word.
    if (inWord && /^\d+$/.test(word)) {
      word = '';
      inWord = false;
    } else endWord();
    let j = i;
    while ('<>&'.includes(cmd[j + 1] ?? '|')) j++;
    dropNextWord = true;
    return j;
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? '';
    const next = cmd[i + 1] ?? '';
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\') {
      if (next === '\n') i++;
      else if (quote === '"' && !'"\\$`'.includes(next)) word += c;
      else {
        word += next;
        i++;
      }
      inWord = true;
      continue;
    }
    if (c === '$' && next === '(') {
      i++;
      open(false);
      continue;
    }
    if (c === '`') {
      if (frames[frames.length - 1]?.tick) close();
      else open(true);
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (c === ' ' || c === '\t' || c === '\r') endWord();
    else if (c === '\n' || c === ';') endCommand(false);
    else if (c === '|') {
      if (next === '|' || next === '&') i++;
      endCommand(next !== '|');
    } else if (c === '&') {
      if (next === '>') i = redirect(i);
      else {
        if (next === '&') i++;
        endCommand(false);
      }
    } else if (c === '<' || c === '>') i = redirect(i);
    else if (c === '(') {
      const top = frames[frames.length - 1];
      if (top && !top.tick) top.depth++;
      endCommand(false);
    } else if (c === ')') {
      const top = frames[frames.length - 1];
      if (top && !top.tick && top.depth === 0) close();
      else {
        if (top && !top.tick) top.depth--;
        endCommand(false);
      }
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand(false);
  return out;
}

const SHELL_NAME = /^(?:ba|z|da|k|fi)?sh$/;
const PYTHON_NAME = /^python[0-9.]*$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{']);
// Commands that run the rest of their argv as a command: the short options
// and long options that consume the next word, and fixed operands before the
// command (timeout's DURATION).
const WRAPPERS: Record<string, { short: string; long: string[]; operands?: number }> = {
  env: { short: 'uCS', long: ['--unset', '--chdir', '--split-string'] },
  sudo: {
    short: 'ugpChDrtTUR',
    long: [
      '--user',
      '--group',
      '--prompt',
      '--host',
      '--chdir',
      '--role',
      '--type',
      '--other-user',
    ],
  },
  command: { short: '', long: [] },
  builtin: { short: '', long: [] },
  exec: { short: 'a', long: [] },
  nice: { short: 'n', long: ['--adjustment'] },
  nohup: { short: '', long: [] },
  time: { short: 'fo', long: ['--format', '--output'] },
  timeout: { short: 'sk', long: ['--signal', '--kill-after'], operands: 1 },
  xargs: {
    short: 'adEILnPs',
    long: ['--arg-file', '--delimiter', '--max-lines', '--max-args', '--max-procs', '--max-chars'],
  },
};
// node options whose value may be the next word (`--input-type module`).
const NODE_ARG_LONG = new Set([
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--input-type',
  '--conditions',
  '--env-file',
  '--title',
  '--disable-warning',
  '--watch-path',
]);

const commandName = (word: string): string => (word.split('/').pop() ?? word).toLowerCase();

/** Index of the first word after `words[i..]`'s options (getopt rules). */
function skipOptions(words: string[], i: number, short: string, long: string[]): number {
  let k = i;
  while (k < words.length) {
    const w = words[k] ?? '';
    if (w === '--') return k + 1;
    if (!w.startsWith('-') || w === '-') return k;
    k++;
    if (w.startsWith('--')) {
      if (!w.includes('=') && long.includes(w)) k++;
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      if (short.includes(w[j] ?? '')) {
        if (j === w.length - 1) k++;
        break;
      }
    }
  }
  return k;
}

/** The command a simple command runs once assignments, keywords and wrappers are peeled off. */
function commandHead(words: string[]): { name: string; viaXargs: boolean } | null {
  let i = 0;
  let viaXargs = false;
  for (;;) {
    while (i < words.length && (ASSIGNMENT.test(words[i] ?? '') || KEYWORDS.has(words[i] ?? ''))) {
      i++;
    }
    const head = words[i];
    if (head === undefined) return null;
    const name = commandName(head);
    const wrapper = WRAPPERS[name];
    if (!wrapper) return { name, viaXargs };
    if (name === 'xargs') viaXargs = true;
    i = skipOptions(words, i + 1, wrapper.short, wrapper.long) + (wrapper.operands ?? 0);
  }
}

function shellEvalFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? '';
    if (w.startsWith('--')) {
      if (w === '--command' || w.startsWith('--command=')) return true;
      if (w === '--') return false;
      if (w === '--rcfile' || w === '--init-file') i++;
      continue;
    }
    if (!/^[-+][A-Za-z]+$/.test(w)) return false;
    if (w.startsWith('-') && w.includes('c')) return true;
    // bash reads `-o`/`-O`'s argument from the NEXT word, one per letter.
    for (const ch of w) if (ch === 'o' || ch === 'O') i++;
  }
  return false;
}

function pythonEvalFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? '';
    if (w === '--' || w === '-' || !w.startsWith('-')) return false;
    if (w.startsWith('--')) {
      if (w === '--check-hash-based-pycs') i++;
      continue;
    }
    for (let j = 1; j < w.length; j++) {
      const ch = w[j];
      if (ch === 'c') return true;
      if (ch === 'm') return false;
      if (ch === 'W' || ch === 'X') {
        if (j === w.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

function nodeEvalFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const w = args[i] ?? '';
    if (w === '--' || w === '-' || !w.startsWith('-')) return false;
    if (w.startsWith('--')) {
      const name = w.split('=')[0];
      if (name === '--eval' || name === '--print') return true;
      if (!w.includes('=') && NODE_ARG_LONG.has(w)) i++;
      continue;
    }
    if (/[ep]/.test(w)) return true;
    if (w === '-r' || w === '-C') i++;
  }
  return false;
}

/** The inline-eval wrapper `command` uses, or `null`. See the section comment above. */
export function inlineEvalReason(command: string): string | null {
  for (const { words, piped } of splitSimpleCommands(command)) {
    for (let i = 0; i < words.length; i++) {
      const name = commandName(words[i] ?? '');
      const args = words.slice(i + 1);
      if (SHELL_NAME.test(name) && shellEvalFlag(args)) return 'inline shell eval (sh -c)';
      if (PYTHON_NAME.test(name) && pythonEvalFlag(args)) {
        return 'inline interpreter eval (python -c)';
      }
      if ((name === 'node' || name === 'nodejs') && nodeEvalFlag(args)) {
        return 'inline interpreter eval (node -e)';
      }
    }
    const head = commandHead(words);
    if (head?.name === 'eval') return 'inline shell eval (eval)';
    if (piped && head && !head.viaXargs && SHELL_NAME.test(head.name)) {
      return 'input piped into a shell';
    }
  }
  return null;
}

// Approval-required, NOT hardline: shapes a human may reasonably want to run
// (`kill $(lsof -t -i:3000)`, a commit message built with `$(cat msg)`) but
// that hide what actually executes from every pattern above. `checkCommand`
// does not refuse them; `approvalRequiredReason` names them, and
// - the danger predicate (`createDangerPredicate`,
//   packages/wiring/src/danger-predicate.ts) flags them in every approval
//   mode, so a surface with a human asks and a surface without one refuses;
// - the guard hook below refuses them on a loop no approval gate covers
//   (CLI, TUI, ACP) — fail closed — and leaves them to the gate on a loop
//   that has one (`approvalGated`, wired by `composeAllTools` from
//   `hasHostApprovalGate`).
// Command substitution was hardline under D1(b) of plan
// openclaw-2026.9.6-gaps; it moved here because hardline has no approval path.
const APPROVAL_PATTERNS: Array<{ test: (cmd: string) => boolean; reason: string }> = [
  {
    // Command substitution: $(…) and backticks. `$((…))` is arithmetic and
    // runs nothing, so it is excluded. The bodies of quoted heredocs are
    // literal text (bash never substitutes in them), so they are not tested
    // (`stripQuotedHeredocBodies`); only `approvalRequiredReason` strips —
    // the hardline `PATTERNS` always read the full command.
    test: (raw) => {
      const cmd = stripQuotedHeredocBodies(raw);
      return /\$\((?!\()/.test(cmd) || /`[^`]*`/.test(cmd);
    },
    reason: 'command substitution',
  },
];

// Tokens of the fail-closed heredoc allowlist (`isLiteralHeredocSink`). A word
// has no `$`, backtick, backslash or glob/paren characters; a redirection
// names a plain file or a descriptor.
const SINK_FILE = String.raw`(?:[A-Za-z0-9_./~@%+,:=-]+|'[^'$\`\\\n]*'|"[^"$\`\\\n]*")`;
const SINK_TOKEN = new RegExp(
  String.raw`[ \t]*(?:(<<-?[ \t]*(?:'[^'$\`\n]*'|"[^"$\`\n]*"|\\[A-Za-z0-9_]+))|(\d*>>?[ \t]*${SINK_FILE}|\d*>&\d+)|(&&|;)|(${SINK_FILE}))`,
  'y',
);

/**
 * Walks `text` token by token. Returns false when anything outside the
 * allowlist appears. `first`: the first word must be `cat` or `tee` (the
 * segment before the operator). After `&&` or `;` the next word must again be
 * `cat` or `tee`, and the text may not end on a separator.
 */
function sinkTokensOk(text: string, first: boolean): boolean {
  let expectCommand = first;
  let pos = 0;
  SINK_TOKEN.lastIndex = 0;
  while (pos < text.length) {
    if (/^[ \t]*$/.test(text.slice(pos))) break;
    SINK_TOKEN.lastIndex = pos;
    const m = SINK_TOKEN.exec(text);
    if (!m) return false;
    pos = SINK_TOKEN.lastIndex;
    if (m[3] !== undefined) {
      if (first || expectCommand) return false;
      expectCommand = true;
    } else if (expectCommand) {
      if (m[4] !== 'cat' && m[4] !== 'tee') return false;
      expectCommand = false;
    }
  }
  return !expectCommand;
}

/**
 * Whether the quoted heredoc operator at `opAt` (operator text `opLen` long)
 * feeds a command that only copies its input: `cat` or `tee`. Allowlist, so
 * every shape not named here keeps its body scanned:
 *  a) the segment of the operator's line from the last `;`, `&&`, `||`, `|`
 *     or line start to the operator is `cat`/`tee` plus plain words and
 *     redirections (no `$`, backtick, quote tricks);
 *  b) after the operator only redirections, other quoted heredoc operators
 *     and further `cat`/`tee` commands joined by `&&` or `;` appear: no
 *     pipe, no `||`, no trailing `\`, `&&` or `;`;
 *  c) no `#` starting a word and no `((` before the operator on its line,
 *     and the previous line does not end in `\` (the owner could be there);
 * and nothing in the command defines a `cat`/`tee` function or alias.
 */
function isLiteralHeredocSink(command: string, opAt: number, opLen: number): boolean {
  if (/\b(?:cat|tee)[ \t]*\([ \t]*\)|\b(?:function|alias)[ \t]+(?:cat|tee)\b/.test(command)) {
    return false;
  }
  const lineStart = command.lastIndexOf('\n', opAt - 1) + 1;
  if (lineStart > 0) {
    const prev = command.slice(command.lastIndexOf('\n', lineStart - 2) + 1, lineStart - 1);
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(prev)) return false;
  }
  const lineEnd = command.indexOf('\n', opAt);
  const before = command.slice(lineStart, opAt);
  const after = command.slice(opAt + opLen, lineEnd < 0 ? command.length : lineEnd);
  if (/(?:^|[ \t;&|(])#|\(\(/.test(before)) return false;
  const segment = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('|')) + 1);
  const owner = segment.slice(segment.lastIndexOf('&&') < 0 ? 0 : segment.lastIndexOf('&&') + 2);
  return sinkTokensOk(owner, true) && sinkTokensOk(after, false);
}

/**
 * `command` with the bodies of QUOTED heredocs (`<<'X'`, `<<"X"`, `<<\X`, and
 * the `<<-` forms) removed: from the line after the operator up to the line
 * that is exactly the terminator (leading tabs allowed for `<<-`). A body is
 * stripped only when `isLiteralHeredocSink` accepts the operator's line (a
 * fail-closed allowlist: `cat`/`tee` with plain words and redirections).
 * Everything else keeps its body: unquoted `<<X` bodies, any other command
 * (`bash`, `ssh`, `f` a function, `$S`), an operator in a comment, in
 * arithmetic or inside quotes, a pipe or `\` continuation after the operator,
 * a `<<<` here-string, and an unterminated quoted heredoc. Text after the
 * terminator stays. Pinned by `__tests__/guard-heredoc.test.ts` and the
 * 'command substitution inside heredoc bodies' tests in `__tests__/guard.test.ts`.
 */
export function stripQuotedHeredocBodies(command: string): string {
  if (!command.includes('<<')) return command;
  type Pending = { delim: string; dash: boolean; strip: boolean };
  const queue: Pending[] = [];
  let out = '';
  let quote: '' | "'" | '"' = '';
  let i = 0;
  while (i < command.length) {
    const ch = command[i] as string;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = '';
      i++;
      continue;
    }
    if (ch === '\\') {
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '"') quote = '';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '\n' && queue.length > 0) {
      out += '\n';
      i++;
      for (const p of queue) {
        let body = '';
        let terminated = false;
        while (i < command.length) {
          const end = command.indexOf('\n', i);
          const line = command.slice(i, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end + 1;
          const bare = p.dash ? line.replace(/^\t+/, '') : line;
          if (bare === p.delim) {
            out += `${p.strip ? '' : body}${line}${end < 0 ? '' : '\n'}`;
            terminated = true;
            break;
          }
          body += `${line}${end < 0 ? '' : '\n'}`;
        }
        if (!terminated) out += body; // unterminated: keep the text
      }
      queue.length = 0;
      continue;
    }
    if (
      ch === '<' &&
      command.startsWith('<<', i) &&
      command[i - 1] !== '<' &&
      command[i + 2] !== '<'
    ) {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\([A-Za-z0-9_]+)|([A-Za-z0-9_]+))/.exec(
        command.slice(i),
      );
      if (m) {
        const delim = m[2] ?? m[3] ?? m[4] ?? m[5] ?? '';
        const quoted = m[5] === undefined;
        queue.push({
          delim,
          dash: m[1] === '-',
          strip: quoted && isLiteralHeredocSink(command, i, m[0].length),
        });
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

// Ch.5 — bash argv fs-path floor (defense-in-depth on top of the
// always-deny ScopedStorage floor). The shell can build paths in many
// ways the regex doesn't catch (`$HOME/.ssh`, `$(pwd)/.ssh`, `eval`,
// command substitution, glob), so this is NOT the boundary. The
// ScopedStorage always-deny list IS. This catalog catches lazy attacks
// that emit a literal credential path in the command string.
// Match a credential path no matter where it appears in the command —
// `cat ~/.ssh/id_rsa`, `cat /home/u/.ssh/id_rsa`, `head < /etc/passwd`,
// all should fire. Each pattern requires a path-segment boundary
// (`/` or end of token) AFTER the file portion so suffix collisions
// like `.bash_history.example` don't false-positive.
//
// Each entry's `paths` are selected from the canonical `sensitiveDenyPaths()`
// manifest rather than re-hardcoded, so the deny set stays single-sourced.
// The argv floor covers only the subset of the manifest a regex can safely
// match in an arbitrary shell string; the parity test asserts every path
// here is a manifest member.
function denyPathsEndingWith(...suffixes: string[]): string[] {
  const deny = sensitiveDenyPaths();
  return suffixes.flatMap((suffix) => deny.filter((p) => p === suffix || p.endsWith(suffix)));
}

export const ARGV_FS_DENY_PATTERNS: Array<{ test: (cmd: string) => boolean; paths: string[] }> = [
  {
    test: (cmd) => /\/\.ssh\/(?:id_|authorized|known)/.test(cmd),
    paths: denyPathsEndingWith('/.ssh'),
  },
  {
    test: (cmd) => /\/\.aws\/credentials(?:[/\s]|$)/.test(cmd),
    paths: denyPathsEndingWith('/.aws/credentials'),
  },
  { test: (cmd) => /\/\.gnupg(?:[/\s]|$)/.test(cmd), paths: denyPathsEndingWith('/.gnupg') },
  { test: (cmd) => /\/\.netrc(?:[\s]|$)/.test(cmd), paths: denyPathsEndingWith('/.netrc') },
  {
    test: (cmd) => /\/etc\/(?:passwd|shadow|sudoers)(?:[/\s]|$)/.test(cmd),
    paths: denyPathsEndingWith('/etc/passwd', '/etc/shadow', '/etc/sudoers'),
  },
  {
    test: (cmd) => /(?:^|\s|<|>|\/)\.(?:bash|zsh|psql|mysql)_history(?:[\s]|$)/.test(cmd),
    paths: denyPathsEndingWith('_history'),
  },
];

// S16 — the Ethos state dir on the argv floor. A command that names a state
// dir at all is refused: on local posture the shell runs as the Ethos user and
// no Storage mediates it, so this is the only check between the agent and its
// own `toolset.yaml` (hot-reloaded next turn), `config.yaml`, `mcp.json` and
// every personality's `sessions.db`. The dirs come from `ethosStateDirs()` —
// the same roster module (`packages/storage-fs/src/sensitive-paths.ts`) whose
// entries ScopedStorage and ScopedFs deny — so the two cannot drift.
//
// Wider than the always-deny roster on purpose: the roster must leave the
// personality's own directory reachable (MEMORY.md), but a shell that reaches
// the state dir can edit the definition files beside it, which only Storage's
// write-deny list protects. Same honest scope as everything above: `cd ~;
// sed -i … .ethos/…`, `$(printf ~)/.ethos` or a variable holding the path all
// pass. The Docker sandbox is the boundary — the default posture, which the
// operator turns off with `execution.containerized: true`,
// `ETHOS_EXECUTION_BACKEND=local` or `execution.allowLocalFallback: true`
// (`resolveExecutionPosture`, packages/wiring/src/resolve-execution-posture.ts).
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A path ends at `/`, whitespace, a quote, a shell operator or end of string.
const PATH_END = '(?=[/\\s\'"`;|&)]|$)';

export function stateDirReference(cmd: string): string | null {
  const defaultDir = join(homedir(), '.ethos');
  // Deny-side match: on APFS/NTFS `~/.ETHOS` is the state dir too, so the
  // command, the dir and the spellings are all compared as `foldDenyKey`
  // keys (UBP-008). On Linux the fold is the identity.
  const probe = foldDenyKey(cmd);
  for (const dir of ethosStateDirs()) {
    const spellings = [escapeRegExp(foldDenyKey(dir))];
    if (dir === defaultDir) {
      spellings.push(foldDenyKey(String.raw`(?:~|\$HOME|\$\{HOME\})/\.ethos`));
    }
    if (new RegExp(`(?:${spellings.join('|')})${PATH_END}`).test(probe)) return dir;
  }
  if (/\$\{?ETHOS_STATE_DIR\b/.test(cmd)) return '$ETHOS_STATE_DIR';
  return null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export type DangerResult = { dangerous: false } | { dangerous: true; reason: string };

export function checkCommand(command: string): DangerResult {
  for (const { test, reason } of PATTERNS) {
    if (test(command)) return { dangerous: true, reason };
  }
  const evalReason = inlineEvalReason(command);
  if (evalReason) return { dangerous: true, reason: evalReason };
  // The argv patterns are lowercase literals; testing the folded command makes
  // `cat ~/.SSH/id_rsa` fire on a case-insensitive filesystem (UBP-008).
  const folded = foldDenyKey(command);
  for (const { test, paths } of ARGV_FS_DENY_PATTERNS) {
    if (test(folded)) {
      return { dangerous: true, reason: `command targets always-deny path '${paths.join(', ')}'` };
    }
  }
  const stateDir = stateDirReference(command);
  if (stateDir)
    return { dangerous: true, reason: `command names the Ethos state dir '${stateDir}'` };
  return { dangerous: false };
}

/**
 * Why `command` needs a human's approval, or `null`. Not a refusal: the caller
 * checks `checkCommand` first — a hardline command is refused whatever this
 * says. See APPROVAL_PATTERNS for who acts on it.
 */
export function approvalRequiredReason(command: string): string | null {
  for (const { test, reason } of APPROVAL_PATTERNS) {
    if (test(command)) return reason;
  }
  return null;
}

export interface GuardHookOptions {
  /**
   * True when the loop this hook guards also carries a host approval gate — a
   * `before_tool_call` hook built on the danger predicate that asks a human or
   * refuses. The guard then leaves approval-required commands to that gate.
   * Absent or false → the guard refuses them itself (no one could approve).
   * Read per call. Hardline commands are refused either way.
   */
  approvalGated?: () => boolean;
}

function approvalRefusal(reason: string): string {
  return (
    `Command blocked: ${reason} requires explicit human approval, and this surface cannot ask for it. ` +
    'Rewrite the command without it, or run it from a surface with approval prompts ' +
    '(the web UI, or a chat platform with approval cards).'
  );
}

/**
 * The hard-blocking `before_tool_call` guard. Checks `args.command` of every
 * tool named in `toolNames` (default: `terminal` only). Wiring passes
 * `TERMINAL_CHECKED_TOOLS` (packages/wiring/src/danger-predicate.ts) so
 * `run_tests` / `lint`, whose `command` also reaches `bash -c`, are blocked by
 * the same rules (EXE-001). An approval-required command
 * (`approvalRequiredReason`) is refused too unless `opts.approvalGated` says a
 * host approval gate covers this loop.
 */
export function createTerminalGuardHook(
  toolNames: ReadonlyArray<string> = ['terminal'],
  opts: GuardHookOptions = {},
): (payload: BeforeToolCallPayload) => Promise<Partial<BeforeToolCallResult> | null> {
  return async (payload) => {
    if (!toolNames.includes(payload.toolName)) return null;
    const args = payload.args as { command?: string };
    if (!args.command) return null;
    const result = checkCommand(args.command);
    if (result.dangerous) {
      return {
        error: `Command blocked: ${result.reason}. This operation requires explicit human approval before proceeding.`,
      };
    }
    const approval = approvalRequiredReason(args.command);
    if (approval && opts.approvalGated?.() !== true) return { error: approvalRefusal(approval) };
    return null;
  };
}
