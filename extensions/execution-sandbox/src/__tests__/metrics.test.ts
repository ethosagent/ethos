// Plan 08 Task 1.6: restore p50/p95 per provider, pause refusals and silent downgrades, from
// the ledger's events. Seeded events in, expected numbers out.
import { describe, expect, it } from 'vitest';
import type { SandboxEvent } from '../ledger-port';
import { formatProviderMetrics, percentile, providerMetrics } from '../metrics';
import { createMemoryLedger } from '../testing';

const ev = (
  workspaceKey: string,
  kind: string,
  ok: boolean,
  durationMs: number | null,
  detail: string | null = null,
): SandboxEvent => ({
  workspaceKey,
  kind,
  ok,
  durationMs,
  detail,
  createdAt: 0,
});

describe('percentile (nearest rank)', () => {
  it.each([
    [[], 50, null],
    [[7], 95, 7],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50, 5],
    [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95, 10],
    [[10, 1, 5], 50, 5],
  ])('%j p%i = %s', (values, p, want) => expect(percentile(values, p)).toBe(want));
});

describe('providerMetrics', () => {
  function seeded() {
    const l = createMemoryLedger();
    for (const [key, provider] of [
      ['goal:a', 'e2b'],
      ['goal:b', 'e2b'],
      ['goal:c', 'fake'],
    ] as const) {
      l.insertCreating({
        workspaceKey: key,
        provider,
        template: 't',
        cpu: 1,
        memoryMb: 512,
        createdAt: 0,
      });
    }
    l.transition('goal:b', undefined, ['creating'], 'destroyed');
    const restores = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    for (const ms of restores) l.recordEvent(ev('goal:a', 'restore', true, ms, 'memory'));
    l.recordEvent(ev('goal:a', 'restore', false, 50, 'busy')); // a failed restore is not a latency sample
    l.recordEvent(ev('goal:b', 'hibernate', false, 10, 'busy')); // a refused pause
    l.recordEvent(ev('goal:b', 'hibernate', false, 10, 'not_found')); // a vanished box is not a refusal
    l.recordEvent(ev('goal:a', 'downgrade', false, null, 'hibernate:memory->filesystem'));
    l.recordEvent(ev('goal:c', 'restore', true, 42, 'filesystem'));
    l.recordSeedSnapshot({
      provider: 'e2b',
      urlHash: 'h',
      commitSha: 'c1',
      snapshotRef: 's1',
      createdAt: 0,
      expiresAt: null,
    });
    l.recordSeedSnapshot({
      provider: 'e2b',
      urlHash: 'h',
      commitSha: 'c2',
      snapshotRef: 's2',
      createdAt: 0,
      expiresAt: 5,
    });
    return l;
  }

  it('reports restore percentiles, refusals, downgrades and seed snapshots per provider', () => {
    expect(providerMetrics(seeded(), 'e2b')).toEqual({
      provider: 'e2b',
      workspaces: 1,
      restores: 10,
      restoreP50Ms: 500,
      restoreP95Ms: 1000,
      pauseRefusals: 1,
      downgrades: 1,
      seedSnapshots: 2,
    });
    expect(providerMetrics(seeded(), 'fake')).toMatchObject({
      workspaces: 1,
      restores: 1,
      restoreP50Ms: 42,
      downgrades: 0,
      seedSnapshots: 0,
    });
  });

  it('a provider with no rows reports zeros and null percentiles', () => {
    expect(providerMetrics(createMemoryLedger(), 'e2b')).toEqual({
      provider: 'e2b',
      workspaces: 0,
      restores: 0,
      restoreP50Ms: null,
      restoreP95Ms: null,
      pauseRefusals: 0,
      downgrades: 0,
      seedSnapshots: 0,
    });
  });
});

describe('formatProviderMetrics', () => {
  const m = {
    provider: 'e2b',
    workspaces: 2,
    restores: 3,
    restoreP50Ms: 120,
    restoreP95Ms: 900,
    pauseRefusals: 1,
    downgrades: 0,
    seedSnapshots: 4,
  };
  it('is the one line the CLI and doctor print', () => {
    expect(formatProviderMetrics(m)).toBe(
      'restore p50 120 ms · p95 900 ms (3) · pause refusals 1 · downgrades 0 · seed snapshots 4',
    );
  });
  it('shows a dash when there were no restores', () => {
    expect(
      formatProviderMetrics({ ...m, restores: 0, restoreP50Ms: null, restoreP95Ms: null }),
    ).toMatch(/^restore p50 - · p95 - \(0\)/);
  });
});
