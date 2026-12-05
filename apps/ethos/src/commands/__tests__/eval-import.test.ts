import type { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { executeEvalImport, type ImportDeps, parseEvalImportArgs } from '../eval-import';

function thrown(fn: () => unknown): EthosError {
  try {
    fn();
  } catch (err) {
    return err as EthosError;
  }
  throw new Error('expected a throw');
}

describe('parseEvalImportArgs', () => {
  it('takes the suite id, an optional --limit and ignores --json', () => {
    expect(parseEvalImportArgs(['swebench-verified'])).toEqual({ suiteId: 'swebench-verified' });
    expect(parseEvalImportArgs(['swebench-verified', '--limit', '5', '--json'])).toEqual({
      suiteId: 'swebench-verified',
      limit: 5,
    });
    expect(parseEvalImportArgs(['--limit', '7', 'swebench-verified'])).toEqual({
      suiteId: 'swebench-verified',
      limit: 7,
    });
  });

  it.each([
    [[], /suite id/],
    [['a', 'b'], /one suite/],
    [['a', '--limit'], /--limit/],
    [['a', '--limit', '0'], /positive integer/],
    [['a', '--limit', '2.5'], /positive integer/],
    [['a', '--limit', 'x'], /positive integer/],
    [['a', '--bogus'], /Unknown option/],
  ])('refuses %j', (args, message) => {
    const err = thrown(() => parseEvalImportArgs(args));
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.cause).toMatch(message);
    expect(err.action).toContain('ethos eval import');
  });
});

describe('executeEvalImport', () => {
  const summary = {
    suiteId: 'swebench-verified',
    revision: 'a'.repeat(40),
    imported: 5,
    rows: 500,
    unknownDifficulty: 2,
  };

  function deps(): { deps: ImportDeps; calls: unknown[][] } {
    const calls: unknown[][] = [];
    return {
      calls,
      deps: {
        importSuite: async (_config, suiteId, opts) => {
          calls.push([suiteId, opts.limit]);
          opts.onProgress?.({ phase: 'resolve', done: 1, total: 5 });
          return summary;
        },
        say: () => {},
      },
    };
  }

  it('returns the --json document { ok, mode, suiteId, revision, imported, rows, unknownDifficulty }', async () => {
    const d = deps();
    const doc = await executeEvalImport(['swebench-verified', '--limit', '5'], {}, d.deps);
    expect(doc).toEqual({ ok: true, mode: 'import', ...summary });
    expect(d.calls).toEqual([['swebench-verified', 5]]);
  });

  it('passes no limit when --limit is absent', async () => {
    const d = deps();
    await executeEvalImport(['swebench-verified'], {}, d.deps);
    expect(d.calls).toEqual([['swebench-verified', undefined]]);
  });

  it('lets an importer failure propagate untouched', async () => {
    const err = await executeEvalImport(
      ['swebench-verified'],
      {},
      {
        importSuite: async () => {
          throw new Error('offline');
        },
        say: () => {},
      },
    ).catch((e: unknown) => e);
    expect((err as Error).message).toBe('offline');
  });
});
