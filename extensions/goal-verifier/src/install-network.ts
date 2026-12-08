import type { ExecutableCheck, VerifierSpec } from '@ethosagent/types';

/**
 * A goal check runs on a fresh checkout with no installed dependencies, so a drafted check that
 * installs them needs network egress. `grantInstallNetwork` sets `network: 'egress'` on such a
 * `command` check. It runs on DRAFTED specs only (`goal_propose_checks`, extensions/tools-goals/src/index.ts);
 * a locked spec is immutable and never passes through it. The tier rises through `classifyTier`
 * (tier.ts: a command with egress is T1). Pinned by __tests__/install-network.test.ts and
 * tools-goals __tests__/propose-checks.test.ts.
 *
 * `test` checks carry an optional `network` too (packages/types TestCheck), upgraded the same way.
 * Limitation: commands wrapped in `sh -c '...'` are not matched: quoted text is blanked so
 * `echo "npm ci"` does not count.
 */

const END = String.raw`(?=\s|$|[;&|)])`;
const INSTALLS = [
  String.raw`npm\s+(?:ci|install|i)`,
  String.raw`pnpm\s+(?:install|i)`,
  String.raw`yarn\s+install`,
  String.raw`yarn(?:\s+-\S+)*(?=\s*$|\s*[;&|)])`,
  String.raw`bun\s+install`,
  String.raw`(?:python3?\s+-m\s+)?pip3?\s+install`,
  String.raw`poetry\s+install`,
  String.raw`uv\s+(?:sync|pip\s+install)`,
  String.raw`cargo\s+(?:fetch|build)`,
  String.raw`go\s+mod\s+download`,
  String.raw`bundle\s+install`,
  String.raw`composer\s+install`,
];
// A command starts at the beginning, after `;` `&` `|` `(` `{`, or after then/do/else; env assignments and sudo/env/time may precede it.
const INSTALL_RE = new RegExp(
  String.raw`(?:^|[;&|({]|\b(?:then|do|else)\b)\s*(?:(?:sudo|env|time)\s+|[A-Za-z_]\w*=\S*\s+)*(?:${INSTALLS.join('|')})${END}`,
);

/** Blank quoted text and `#` comments, and turn newlines into `;`, so only real command words are matched. */
function stripNoise(run: string): string {
  const s = run.replace(/\\\n/g, ' ');
  let out = '';
  let quote: string | null = null;
  let comment = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (comment) {
      if (ch === '\n') {
        comment = false;
        out += ';';
      }
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
        out += ch;
      } else out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(s.charAt(i - 1)))) {
      comment = true;
    } else out += ch === '\n' ? ';' : ch;
  }
  return out;
}

/** Whether a shell command line runs a dependency install at a command boundary. */
export function installsDependencies(run: string): boolean {
  return INSTALL_RE.test(stripNoise(run));
}

/**
 * Pure. Returns a spec where every `command` or `test` check that installs dependencies and has network absent
 * or `none` gets `network: 'egress'`, plus one note naming those checks (null when none changed).
 */
export function grantInstallNetwork(spec: VerifierSpec): {
  spec: VerifierSpec;
  note: string | null;
} {
  const ids: string[] = [];
  const checks = spec.checks.map((c): ExecutableCheck => {
    if (
      (c.kind !== 'command' && c.kind !== 'test') ||
      c.network === 'egress' ||
      !installsDependencies(c.run)
    )
      return c;
    ids.push(c.id);
    return { ...c, network: 'egress' };
  });
  if (ids.length === 0) return { spec, note: null };
  const note =
    ids.length === 1
      ? `check ${ids[0]} installs dependencies, so its network was set to egress`
      : `checks ${ids.join(', ')} install dependencies, so their network was set to egress`;
  return { spec: { ...spec, checks }, note };
}
