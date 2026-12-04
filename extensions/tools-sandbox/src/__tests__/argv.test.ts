import { describe, expect, it } from 'vitest';
import { GIT_READ_ENV, GIT_READ_FLAGS, INSPECT_LIMITS, pathAllowed, planInspect } from '../argv';

const CTX = { root: '/workspace', gitDir: '/workspace/repo', bufferLines: 500 };
const plan = (args: Record<string, unknown>) => planInspect({ workspace: 'goal:g1', ...args }, CTX);

function command(args: Record<string, unknown>): string {
  const p = plan(args);
  if (!p.ok || p.plan.type !== 'exec') throw new Error(`no exec plan: ${JSON.stringify(p)}`);
  return p.plan.command;
}

const G = (dir: string) =>
  `GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 GIT_OPTIONAL_LOCKS=0 ` +
  `GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat GIT_EXTERNAL_DIFF= ` +
  `GIT_DIR="${dir}/.git" GIT_WORK_TREE="${dir}" git --no-pager -c core.fsmonitor=false ` +
  `-c core.pager=cat -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null ` +
  `-c diff.external= -c diff.ignoreSubmodules=all -c log.showSignature=false`;

describe('planInspect renders exactly the allowed shapes (plan 08 Task 1.5.2)', () => {
  it('pins the verified git env and flag set', () => {
    expect(GIT_READ_ENV.join(' ')).toBe(
      'GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat PAGER=cat GIT_EXTERNAL_DIFF=',
    );
    expect(GIT_READ_FLAGS.join(' ')).toBe(
      '--no-pager -c core.fsmonitor=false -c core.pager=cat -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -c diff.external= -c diff.ignoreSubmodules=all -c log.showSignature=false',
    );
  });

  it.each([
    [{ op: 'ls', path: '/workspace/src' }, 'ls -la -- "/workspace/src"'],
    [{ op: 'ls' }, 'ls -la -- "/workspace"'],
    [{ op: 'tail', path: '/workspace/log.txt' }, 'tail -n "50" -- "/workspace/log.txt"'],
    [{ op: 'tail', path: '/workspace/a', lines: 500 }, 'tail -n "500" -- "/workspace/a"'],
    [
      { op: 'git', git: 'status' },
      `${G('/workspace/repo')} status --porcelain=v1 --ignore-submodules=all`,
    ],
    [
      { op: 'git', git: 'diff', path: '/workspace/x' },
      `${G('/workspace/x')} diff --no-ext-diff --no-textconv --ignore-submodules=all`,
    ],
    [
      { op: 'git', git: 'diff', stat: true },
      `${G('/workspace/repo')} diff --no-ext-diff --no-textconv --ignore-submodules=all --stat`,
    ],
    [
      { op: 'git', git: 'log', lines: 100 },
      `${G('/workspace/repo')} log -n "100" --oneline --no-show-signature`,
    ],
  ])('%j → %s', (args, expected) => {
    expect(command(args)).toBe(expected);
  });

  it('git carries the filter guard and a realpath check; cat reads without a shell', () => {
    const g = plan({ op: 'git', git: 'status' });
    if (!g.ok || g.plan.type !== 'exec') throw new Error('no plan');
    expect(g.plan.guard?.command).toBe(
      `${G('/workspace/repo')} config --name-only --get-regexp "^filter\\\\."`,
    );
    expect(g.plan.guard?.verdict(0, 'filter.lfs.clean\n')).toMatch(/filter driver/);
    expect(g.plan.guard?.verdict(1, '')).toBeNull();
    expect(g.plan.resolve?.command).toBe('realpath -e -- "/workspace/repo"');
    const c = plan({ op: 'cat', path: '/workspace/a.txt' });
    expect(c).toMatchObject({
      ok: true,
      plan: { type: 'read', path: '/workspace/a.txt', maxBytes: INSPECT_LIMITS.catDefaultBytes },
    });
    expect(plan({ op: 'cat', path: '/workspace/a', maxBytes: 262144 }).ok).toBe(true);
  });

  it('quotes every argument as one word', () => {
    expect(command({ op: 'ls', path: '/workspace/a "b" $(x) `y`' })).toBe(
      'ls -la -- "/workspace/a \\"b\\" \\$(x) \\`y\\`"',
    );
  });

  it('activity makes no box call and is capped at bufferLines', () => {
    expect(plan({ op: 'activity' })).toMatchObject({
      ok: true,
      plan: { type: 'activity', lines: 50 },
    });
    expect(plan({ op: 'activity', lines: 500 }).ok).toBe(true);
    expect(plan({ op: 'activity', lines: 501 }).ok).toBe(false);
  });

  it.each([
    [{ op: 'rm', path: '/workspace/a' }, 'op'],
    [{ op: 'exec', path: '/workspace/a' }, 'op'],
    [{ op: 'ls', path: '/workspace/a; rm -rf x' }, null],
    [{ op: 'ls', path: '/workspace/a; rm -rf /' }, 'path'],
    [{ op: 'git', git: 'push' }, 'git'],
    [{ op: 'git', git: 'commit' }, 'git'],
    [{ op: 'git', git: 'status --porcelain; rm -rf /' }, 'git'],
    [{ op: 'git' }, 'git'],
    [{ op: 'tail', path: '/workspace/a', lines: -1 }, 'lines'],
    [{ op: 'tail', path: '/workspace/a', lines: 501 }, 'lines'],
    [{ op: 'tail', path: '/workspace/a', lines: 1.5 }, 'lines'],
    [{ op: 'tail', path: '/workspace/a', follow: true }, 'follow'],
    [{ op: 'tail', path: '-f' }, 'path'],
    [{ op: 'git', git: 'log', lines: 101 }, 'lines'],
    [{ op: 'cat', path: '/workspace/../etc/shadow' }, 'path'],
    [{ op: 'cat', path: '/proc/1/environ' }, 'path'],
    [{ op: 'cat', path: '/workspace/a\0b' }, 'path'],
    [{ op: 'cat', path: 'relative.txt' }, 'path'],
    [{ op: 'cat', path: '/etc/passwd' }, 'path'],
    [{ op: 'cat' }, 'path'],
    [{ op: 'cat', path: '/workspace/a', maxBytes: 262145 }, 'maxBytes'],
    [{ op: 'ls', path: '/workspace/./a' }, 'path'],
    [{ op: 'ls', path: '/workspace//a' }, 'path'],
    [{ op: 'ls', wake: 'yes' }, 'wake'],
    [{ op: 'ls', command: 'rm -rf /' }, 'command'],
  ])('refuses %j before any provider call', (args, field) => {
    const p = plan(args);
    if (field === null) {
      // A `;` inside a path is a quoted character, never a command separator.
      expect(p.ok && p.plan.type === 'exec' && p.plan.command).toBe(
        'ls -la -- "/workspace/a; rm -rf x"',
      );
      return;
    }
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.field).toBe(field);
  });

  it('refuses a bad workspace key and non-object arguments', () => {
    expect(planInspect({ workspace: 'nokind', op: 'ls' }, CTX).ok).toBe(false);
    expect(planInspect('ls', CTX).ok).toBe(false);
    expect(planInspect(null, CTX).ok).toBe(false);
  });
});

describe('pathAllowed', () => {
  it('accepts the root and paths under it, refuses the rest', () => {
    expect(pathAllowed('/workspace', '/workspace')).toBe(true);
    expect(pathAllowed('/workspace/a/b', '/workspace')).toBe(true);
    expect(pathAllowed('/workspacex', '/workspace')).toBe(false);
    expect(pathAllowed('/workspace/', '/workspace')).toBe(false);
    expect(pathAllowed('/proc/1/environ', '/')).toBe(false);
    expect(pathAllowed('/dev/shm/x', '/')).toBe(false);
  });
});
