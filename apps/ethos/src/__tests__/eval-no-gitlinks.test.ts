import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('eval fixtures are committed as files', () => {
  it('no tracked path under evals/ is a gitlink (mode 160000)', () => {
    const out = execFileSync('git', ['ls-files', '-s', 'evals'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const gitlinks = out
      .split('\n')
      .filter((line) => line.startsWith('160000 '))
      .map((line) => line.split('\t')[1] ?? line);
    expect(gitlinks).toEqual([]);
  });
});
