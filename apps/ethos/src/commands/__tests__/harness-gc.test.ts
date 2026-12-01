import type { Harness } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { runHarnessCommand } from '../harness';

// Plan 05 Task G3: `ethos harness gc [--apply] [--json]` over a fake Harness.

const REPORT = { applied: false, present: 5, kept: 3, removed: ['a'.repeat(64)], skippedRecent: 1 };

function fake(calls: Array<{ apply?: boolean } | undefined>): Harness {
  return {
    gc: async (req?: { apply?: boolean }) => {
      calls.push(req);
      return { ...REPORT, applied: req?.apply === true };
    },
    close() {},
  } as unknown as Harness;
}

describe('ethos harness gc', () => {
  it('is a dry run by default and says how to apply', async () => {
    const calls: Array<{ apply?: boolean } | undefined> = [];
    const out: string[] = [];
    expect(await runHarnessCommand(['gc'], fake(calls), { out: (l) => void out.push(l) })).toBe(0);
    expect(calls[0]?.apply).toBeFalsy();
    const text = out.join('\n');
    expect(text).toContain('would remove 1 unreferenced blob');
    expect(text).toContain('kept 3');
    expect(text).toContain('skipped 1');
    expect(text).toContain('--apply');
  });

  it('--apply deletes and reports removed', async () => {
    const calls: Array<{ apply?: boolean } | undefined> = [];
    const out: string[] = [];
    await runHarnessCommand(['gc', '--apply'], fake(calls), { out: (l) => void out.push(l) });
    expect(calls[0]?.apply).toBe(true);
    expect(out.join('\n')).toContain('removed 1 unreferenced blob');
  });

  it('--json emits the report', async () => {
    const writes: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => {
      writes.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      await runHarnessCommand(['gc', '--json'], fake([]), { out: () => {} });
    } finally {
      process.stdout.write = original;
    }
    expect(JSON.parse(writes.join(''))).toMatchObject({ ok: true, applied: false, kept: 3 });
  });
});
