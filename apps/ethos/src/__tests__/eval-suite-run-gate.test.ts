import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateEvalSuiteRun } from '../commands/eval';

describe('ethos eval suite run install gate', () => {
  it('coach: refuses with exact cause when SOUL.md is missing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'eval-coach-miss-'));
    expect(() => gateEvalSuiteRun('coach', home)).toThrowError(
      expect.objectContaining({
        code: 'PERSONALITY_NOT_FOUND',
        cause: 'personality "coach" is not installed (it is retired as a built-in)',
        action:
          'copy extensions/personalities/data/archived/coach to ~/.ethos/personalities/coach, or skip this suite',
      }),
    );
  });

  it('operator: refuses with exact cause when SOUL.md is missing', async () => {
    const home = await mkdtemp(join(tmpdir(), 'eval-op-miss-'));
    expect(() => gateEvalSuiteRun('operator', home)).toThrowError(
      expect.objectContaining({
        code: 'PERSONALITY_NOT_FOUND',
        cause: 'personality "operator" is not installed (it is retired as a built-in)',
        action:
          'copy extensions/personalities/data/archived/operator to ~/.ethos/personalities/operator, or skip this suite',
      }),
    );
  });

  it('does not throw PERSONALITY_NOT_FOUND when SOUL.md is present', async () => {
    const home = await mkdtemp(join(tmpdir(), 'eval-coach-hit-'));
    const dir = join(home, 'personalities', 'coach');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SOUL.md'), '# coach\n', 'utf8');
    expect(() => gateEvalSuiteRun('coach', home)).toThrowError(
      expect.objectContaining({
        code: 'INVALID_INPUT',
        cause: 'suite execution is not wired yet',
      }),
    );
  });
});
