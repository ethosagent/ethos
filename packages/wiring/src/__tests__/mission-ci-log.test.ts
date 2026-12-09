// `ciLogOf` (mission-default-branch.ts): the CI output a repo hook attached to a red commit under
// `refs/notes/ci-log`, read with the one allow-listed `notes --ref=ci-log show <sha>` on the granted remote.
// A missing note, a refusal, a throw or a malformed sha is '', so a YOLO CI fix item still gets written.
import type { GitExec } from '@ethosagent/tools-missions';
import { describe, expect, it } from 'vitest';
import { ciLogOf } from '../mission-default-branch';

const REMOTE = '/srv/repos/app.git';
const SHA = 'a'.repeat(40);

function exec(answer: { code: number; stdout: string } | Error) {
  const calls: Array<{ args: readonly string[]; where: string | undefined }> = [];
  const fn: GitExec = async (args, opts) => {
    calls.push({ args, where: opts.where });
    if (answer instanceof Error) throw answer;
    return { ...answer, stderr: '' };
  };
  return { fn, calls };
}

describe('ciLogOf', () => {
  it('reads the ci-log note of the commit on the granted remote, host side', async () => {
    const e = exec({ code: 0, stdout: '$ npm ci\nnpm error Missing: x from lock file\n' });
    expect(await ciLogOf(e.fn, 'm1', REMOTE, SHA)).toBe(
      '$ npm ci\nnpm error Missing: x from lock file\n',
    );
    expect(e.calls).toEqual([
      { args: ['--git-dir', REMOTE, 'notes', '--ref=ci-log', 'show', SHA], where: 'remote' },
    ]);
  });

  it('caps what it reads at 64 KiB', async () => {
    const e = exec({ code: 0, stdout: 'x'.repeat(100_000) });
    expect((await ciLogOf(e.fn, 'm1', REMOTE, SHA)).length).toBe(64 * 1024);
  });

  it('is empty for no note, a throw or a malformed sha (which is never sent)', async () => {
    expect(await ciLogOf(exec({ code: 1, stdout: '' }).fn, 'm1', REMOTE, SHA)).toBe('');
    expect(await ciLogOf(exec(new Error('boom')).fn, 'm1', REMOTE, SHA)).toBe('');
    const bad = exec({ code: 0, stdout: 'x' });
    expect(await ciLogOf(bad.fn, 'm1', REMOTE, 'HEAD')).toBe('');
    expect(bad.calls).toEqual([]);
  });
});
