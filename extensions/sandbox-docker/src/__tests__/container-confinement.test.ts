import { describe, expect, it } from 'vitest';
import { DockerSandbox, type ExecResult, type SpawnFn } from '../index';

const PINNED = `swebench/img@sha256:${'a'.repeat(64)}`;

/** A sandbox whose fake docker answers `create` with `createStdout` and `ps` with `psStdout`. */
function fake(opts: { createStdout?: string; createExit?: number; psStdout?: string } = {}): {
  sandbox: DockerSandbox;
  calls: string[][];
} {
  const calls: string[][] = [];
  const spawn: SpawnFn = async (args) => {
    calls.push(args);
    const result: ExecResult = { stdout: '', stderr: '', exitCode: 0 };
    if (args[1] === 'create') {
      return { ...result, stdout: opts.createStdout ?? 'cid-1\n', exitCode: opts.createExit ?? 0 };
    }
    if (args[1] === 'ps') return { ...result, stdout: opts.psStdout ?? '' };
    return result;
  };
  return { sandbox: new DockerSandbox(spawn), calls };
}

describe('createContainer digest pin (defence in depth)', () => {
  it('refuses a tag-only image without spawning', async () => {
    const { sandbox, calls } = fake();
    await expect(sandbox.createContainer('ethos-x', 'swebench/img:latest')).rejects.toThrow(
      /pinned by digest/,
    );
    expect(calls).toHaveLength(0);
  });

  it('accepts a digest-pinned image', async () => {
    const { sandbox, calls } = fake();
    await sandbox.createContainer('ethos-x', PINNED);
    expect(calls).toHaveLength(1);
  });
});

describe('cpOut / removeContainer confinement to containers this sandbox created', () => {
  it('refuses cpOut and removeContainer on a container it did not create, without spawning', async () => {
    const { sandbox, calls } = fake();
    await expect(sandbox.cpOut('other', '/testbed/.', '/w/a', '/w')).rejects.toThrow(
      /not created by this sandbox/,
    );
    await expect(sandbox.removeContainer('other')).rejects.toThrow(/not created by this sandbox/);
    expect(calls).toHaveLength(0);
  });

  it('accepts the name it created and the id docker create printed', async () => {
    const { sandbox, calls } = fake({ createStdout: 'abc123\n' });
    await sandbox.createContainer('ethos-x', PINNED);
    await sandbox.cpOut('abc123', '/testbed/.', '/w/a', '/w');
    await sandbox.cpOut('ethos-x', '/testbed/.', '/w/a', '/w');
    await sandbox.removeContainer('abc123');
    expect(calls.map((c) => c[1])).toEqual(['create', 'cp', 'cp', 'rm']);
  });

  it('forgets a container once removed, by name and by id', async () => {
    const { sandbox } = fake({ createStdout: 'abc123\n' });
    await sandbox.createContainer('ethos-x', PINNED);
    await sandbox.removeContainer('ethos-x');
    await expect(sandbox.cpOut('abc123', '/testbed/.', '/w/a', '/w')).rejects.toThrow(
      /not created by this sandbox/,
    );
    await expect(sandbox.removeContainer('ethos-x')).rejects.toThrow(/not created/);
  });

  it('does not own a container whose create failed', async () => {
    const { sandbox } = fake({ createExit: 1 });
    await sandbox.createContainer('ethos-x', PINNED);
    await expect(sandbox.removeContainer('ethos-x')).rejects.toThrow(/not created/);
  });

  it('removeContainer also accepts a name its own listContainerNames reported for that filter', async () => {
    const { sandbox, calls } = fake({ psStdout: 'sweb.eval.a.run-1\nsweb.eval.b.run-1\n' });
    await sandbox.listContainerNames('run-1');
    await sandbox.removeContainer('sweb.eval.b.run-1');
    expect(calls.at(-1)).toEqual(['docker', 'rm', '-f', 'sweb.eval.b.run-1']);
    await expect(sandbox.cpOut('sweb.eval.a.run-1', '/a', '/w/a', '/w')).rejects.toThrow(
      /not created/,
    );
  });

  it('ignores a listed name that does not contain the filter', async () => {
    const { sandbox } = fake({ psStdout: 'unrelated\n' });
    await sandbox.listContainerNames('run-1');
    await expect(sandbox.removeContainer('unrelated')).rejects.toThrow(/not created/);
  });
});

describe('cpOut host destination confinement', () => {
  it.each([
    ['a sibling of the root', '/w2/a'],
    ['a parent escape', '/w/../etc'],
    ['the filesystem root', '/'],
  ])('refuses %s without spawning', async (_label, dest) => {
    const { sandbox, calls } = fake();
    await sandbox.createContainer('ethos-x', PINNED);
    await expect(sandbox.cpOut('ethos-x', '/testbed/.', dest, '/w')).rejects.toThrow(
      /outside the allowed root/,
    );
    expect(calls).toHaveLength(1);
  });

  it('refuses a relative allowed root', async () => {
    const { sandbox } = fake();
    await sandbox.createContainer('ethos-x', PINNED);
    await expect(sandbox.cpOut('ethos-x', '/testbed/.', '/w/a', 'w')).rejects.toThrow(/Invalid/);
  });

  it('accepts the root itself and a path below it', async () => {
    const { sandbox, calls } = fake();
    await sandbox.createContainer('ethos-x', PINNED);
    await sandbox.cpOut('ethos-x', '/testbed/.', '/w', '/w');
    await sandbox.cpOut('ethos-x', '/testbed/.', '/w/runs/a/workspace', '/w/');
    expect(calls.slice(1).map((c) => c[3])).toEqual(['/w', '/w/runs/a/workspace']);
  });
});
