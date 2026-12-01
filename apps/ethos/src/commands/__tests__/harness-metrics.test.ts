import type { Harness } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { runHarnessCommand } from '../harness';

// Plan 05 Task F1: `ethos harness metrics [--json]` over a fake Harness.

const METRICS = {
  bestHeldout: [
    { at: 't1', suiteVersion: 's1', contender: 0.5, live: 0.4, best: 0.5 },
    { at: 't2', suiteVersion: 's1', contender: 0.7, live: 0.4, best: 0.7 },
  ],
  costPerGeneration: { points: [{ runId: 'r', n: 1, at: 't', costUsd: 1.5 }], median: 1.5 },
  rollback: { promoted: 4, rolledBack: 1, rate: 0.25 },
  admission: { admitted: 1, evaluated: 4, rate: 0.25 },
  dedupeRate: null,
  quota: [{ suiteVersion: 's1', used: 2, max: 20 }],
  winShare: { better: 1, novelty: 1, wins: 2 },
};

const fake = (): Harness => ({ metrics: async () => METRICS, close() {} }) as unknown as Harness;

describe('ethos harness metrics', () => {
  it('prints the targets next to each number', async () => {
    const out: string[] = [];
    const code = await runHarnessCommand(['metrics', 'coder'], fake(), {
      out: (l) => void out.push(l),
    });
    const text = out.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('best held-out 0.700');
    expect(text).toContain('median cost per generation $1.5000');
    expect(text).toContain('rolled back 1 of 4 promoted (25%)');
    expect(text).toContain('admission 1 of 4 (25%)');
    expect(text).toContain('dedupe not recorded');
    expect(text).toContain('s1: 2/20');
    expect(text).toContain('wins 2: better 1, novelty 1');
  });

  it('--json emits the document', async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => {
      writes.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      await runHarnessCommand(['metrics', 'coder', '--json'], fake(), { out: () => {} });
    } finally {
      process.stdout.write = original;
    }
    expect(JSON.parse(writes.join(''))).toMatchObject({ ok: true, rollback: { rate: 0.25 } });
  });

  it('needs a personality', async () => {
    await expect(runHarnessCommand(['metrics'], fake(), { out: () => {} })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});
