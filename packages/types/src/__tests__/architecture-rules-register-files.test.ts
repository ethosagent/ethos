// The guarantee register spans more than one file (`REGISTER_DOCS` in scripts/check-architecture.mjs:
// the register page and the mission rows subpage). These fixtures prove a row on the second file is
// checked in both directions, counts toward the register claims, and that a listed file which is
// missing fails outright instead of being skipped.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const CHECKER = join(REPO_ROOT, 'scripts', 'check-architecture.mjs');
const ARCHITECTURE = join(REPO_ROOT, 'ARCHITECTURE.md');
const BLOB = 'https://github.com/ethosagent/ethos/blob/main';

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function run(only: string, root: string, sidecar: string): { code: number; output: string } {
  try {
    const output = execFileSync(
      'node',
      [
        CHECKER,
        '--only',
        only,
        '--root',
        root,
        '--architecture',
        ARCHITECTURE,
        '--sidecar',
        sidecar,
      ],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { code: 0, output };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

/** A register page with one live row and a subpage with one row (`G-SUB`) citing `sub.ts:1`. */
function fixture(opts?: { subSource?: string; subCites?: boolean; omitSub?: boolean }): {
  root: string;
  sidecar: string;
} {
  const root = scratch();
  const security = join(root, 'docs', 'content', 'security');
  mkdirSync(join(security, 'security-boundary'), { recursive: true });
  mkdirSync(join(root, 'packages', 'kernel', 'src'), { recursive: true });
  writeFileSync(join(root, 'packages', 'kernel', 'src', 'live.ts'), 'export const enforced = 1;\n');
  writeFileSync(
    join(root, 'packages', 'kernel', 'src', 'sub.ts'),
    opts?.subSource ?? 'export const subEnforced = 1;\n',
  );
  writeFileSync(
    join(security, 'security-boundary.md'),
    `### G-LIVE — live\n- **Enforced at.** [\`live.ts:1\`](${BLOB}/packages/kernel/src/live.ts#L1)\n`,
  );
  // The third register file (REGISTER_DOCS) exists but holds no row.
  writeFileSync(join(security, 'security-boundary', 'mission-guarantees-repo.md'), '\n');
  if (!opts?.omitSub) {
    writeFileSync(
      join(security, 'security-boundary', 'mission-guarantees.md'),
      `### G-SUB — a row on the subpage\n${
        opts?.subCites === false
          ? '- **Enforced at.** nothing yet\n'
          : `- **Enforced at.** [\`sub.ts:1\`](${BLOB}/packages/kernel/src/sub.ts#L1)\n`
      }`,
    );
  }
  const sidecar = join(root, 'state.yaml');
  writeFileSync(
    sidecar,
    [
      'version: 1',
      'register_anchors:',
      '  G-LIVE:',
      '    - { path: packages/kernel/src/live.ts, line: 1, contains: "export const enforced" }',
      '  G-SUB:',
      '    - { path: packages/kernel/src/sub.ts, line: 1, contains: "export const subEnforced" }',
      'tiers:',
      '  packages/kernel:',
      '    package: "@ethosagent/kernel"',
      '    tier: 0',
      '    assigned: 2026-08-12',
      '    kernel_paths:',
      '      - packages/kernel/src/live.ts',
      '      - packages/kernel/src/sub.ts',
      'exceptions: []',
    ].join('\n'),
  );
  return { root, sidecar };
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ethos-arch-files-'));
  tmpDirs.push(dir);
  return dir;
}

describe('architecture validator — a second register file', () => {
  it('accepts a subpage row whose citation and anchor both hold', () => {
    const { root, sidecar } = fixture();
    const { code, output } = run('register', root, sidecar);
    expect(code, output).toBe(0);
  });

  it('fails forward when the subpage row cites a line that holds other code', () => {
    const { root, sidecar } = fixture({ subSource: 'export const somethingElse = 1;\n' });
    const { code, output } = run('register', root, sidecar);
    expect(code, output).toBe(1);
    expect(output).toContain('G-SUB');
    expect(output).toContain('export const subEnforced');
  });

  it('fails in reverse when the subpage row no longer cites its anchor and its kernel path', () => {
    const { root, sidecar } = fixture({ subCites: false });
    const { code, output } = run('register', root, sidecar);
    expect(code, output).toBe(1);
    expect(output).toContain('which no citation in the register uses');
    expect(output).toContain('cited by no register row');
  });

  it('fails outright when a listed register file is missing', () => {
    const { root, sidecar } = fixture({ omitSub: true });
    for (const only of ['register', 'register-claims']) {
      const { code, output } = run(only, root, sidecar);
      expect(code, output).toBe(1);
      expect(output).toContain('mission-guarantees.md');
      expect(output).toContain('listed register file does not exist');
    }
  });
});
