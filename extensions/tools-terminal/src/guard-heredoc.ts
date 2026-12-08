// Quoted-heredoc stripper used by the command-substitution approval pattern in
// `guard.ts`. Self-contained: it imports nothing from `guard.ts`, so there is
// no import cycle. Pinned by `__tests__/guard-heredoc.test.ts`.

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
