// `ethos missions save <charter.yaml> [--confirm-widen]`: the owner terminal saves a charter as
// actor `cli` through the same `MissionsRuntime.save` the web charterSave runs; an agent's shell
// cannot, and a widening of an existing mission needs --confirm-widen.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  charter,
  dataDir,
  errorOf,
  run,
  runAgent,
  standalone,
  storage,
} from './missions-cli-fixtures';

const fileOf = (name: string, yaml: string): string => {
  const path = join(dataDir, name);
  writeFileSync(path, yaml);
  return path;
};

const levelOne = (): string =>
  charter('habit-coach')
    .replace('level: 0', 'level: 1')
    .replace('grant: {}', 'workspace: { provider: docker }\ngrant: {}');

describe('ethos missions save', () => {
  it('creates a draft and prints the id, the state and the charter sha', async () => {
    const path = fileOf('c.yaml', charter());
    const out = await run('save', path);
    const mission = (await standalone.missions.open()).view.getMission('habit-coach');
    expect(mission?.state).toBe('draft');
    expect(mission?.charterSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(out.lines).toEqual([
      'habit-coach: saved (draft)',
      `Charter sha: ${mission?.charterSha256}`,
    ]);
    expect(out.data).toMatchObject({
      mission: { id: 'habit-coach', state: 'draft' },
      charterSha256: mission?.charterSha256,
      created: true,
    });
  });

  it('is refused from an agent shell and writes nothing', async () => {
    const path = fileOf('c.yaml', charter());
    const err = await errorOf(runAgent('save', path));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.cause).toContain('owner_terminal_required');
    expect((await standalone.missions.open()).view.getMission('habit-coach')).toBeNull();
  });

  it('is refused from a tool process too', async () => {
    const path = fileOf('c.yaml', charter());
    const err = await errorOf(
      import('../missions').then((m) =>
        m.runMissionsCommand(['save', path], {
          missions: standalone.missions,
          storage,
          dataDir,
          env: undefined as never,
          shellEnv: { ETHOS_TOOL_PROCESS: '1' },
        }),
      ),
    );
    expect((err.details as { reason?: string } | undefined)?.reason).toBe(
      'owner_terminal_required',
    );
  });

  it('refuses a widening of an existing mission without --confirm-widen, accepts it with', async () => {
    await run('save', fileOf('a.yaml', charter()));
    const widened = fileOf('b.yaml', levelOne());
    const err = await errorOf(run('save', widened));
    expect(err.cause).toContain('widening_needs_confirmation');
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.level).toBe(0);
    const out = await run('save', widened, '--confirm-widen');
    expect(out.data).toMatchObject({ created: false });
    expect((await standalone.missions.open()).view.getMission('habit-coach')?.level).toBe(1);
  });

  it('needs a file, and says so when it is missing', async () => {
    expect((await errorOf(run('save'))).code).toBe('INVALID_INPUT');
    expect((await errorOf(run('save', join(dataDir, 'nope.yaml')))).code).toBe('FILE_NOT_FOUND');
  });

  it('reports an unparseable charter as a refusal', async () => {
    const err = await errorOf(run('save', fileOf('bad.yaml', 'id: [')));
    expect(err.code).toBe('INVALID_INPUT');
  });
});
