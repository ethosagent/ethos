// Simplify-review fixes (plan 08 Wave 2): the egress opt-in is re-checked on restore (S1), an
// unreadable creation time counts as now in `list` (S3), and a non-streaming exec's output is
// capped per stream (E5).

import { EXEC_OUTPUT_CAP, EXEC_TRUNCATION_MARKER } from '@ethosagent/execution-sandbox';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, silentLogger, specOf, TOKEN } from './helpers';
import { createMockFly } from './mock-fly';

const build = (mock: ReturnType<typeof createMockFly>, config: Record<string, string>) =>
  createFlyMachinesSandboxProvider(
    {
      config: { app: 'a', ...config },
      secrets: memorySecrets({ [FLY_API_TOKEN_REF]: TOKEN }),
      logger: silentLogger,
    },
    { client: mock.factory },
  );

describe('fly-machines review fixes', () => {
  it('S1: a box made under the opt-in is refused on restore once the opt-in is removed', async () => {
    const mock = createMockFly();
    const before = build(mock, { acceptUnfilteredEgress: 'true' });
    const h = await before.create(specOf());
    const r = await before.hibernate(h, 'filesystem');
    const after = build(mock, {});
    mock.calls.length = 0;
    await expect(after.restore(r.handle, specOf())).rejects.toMatchObject({ code: 'unsupported' });
    expect(mock.calls).toEqual([]);
    expect(await before.status(h)).toBe('hibernated');
  });

  it('S3: a machine whose created_at is unreadable is listed as created now', async () => {
    const mock = createMockFly();
    const p = build(mock, { acceptUnfilteredEgress: 'true' });
    await p.create(specOf());
    const real = mock.client.listMachines.bind(mock.client);
    mock.client.listMachines = async (q) =>
      (await real(q)).map((m) => ({ ...(m as object), created_at: 'not a date' }));
    const t0 = Date.now();
    const [box] = await p.list({ 'ethos.deployment': 'd1' });
    expect(box?.createdAt).toBeGreaterThanOrEqual(t0);
  });

  it('E5: a non-streaming exec keeps at most EXEC_OUTPUT_CAP per stream, then a marker', async () => {
    const mock = createMockFly();
    const p = build(mock, { acceptUnfilteredEgress: 'true' });
    const h = await p.create(specOf());
    mock.client.exec = async () => ({
      stdout: 'x'.repeat(EXEC_OUTPUT_CAP + 10),
      stderr: 'e',
      exit_code: 0,
    });
    const out = await collectExec(p.exec(h, 'big', { env: {} }));
    expect(out.stdout).toHaveLength(EXEC_OUTPUT_CAP + EXEC_TRUNCATION_MARKER.length);
    expect(out.stdout.endsWith(EXEC_TRUNCATION_MARKER)).toBe(true);
    expect(out.stderr).toBe('e');
  });
});
