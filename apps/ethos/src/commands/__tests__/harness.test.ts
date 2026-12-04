import type { Harness } from '@ethosagent/wiring';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runHarnessCommand } from '../harness';

// Plan 05 Task C5: unit half over a fake `Harness`; the end-to-end half is harness-e2e.test.ts.

function fakeHarness(over: Partial<Harness> = {}): Harness {
  const nope = async () => {
    throw new Error('unexpected call');
  };
  return {
    init: nope,
    climb: nope,
    run: nope,
    status: nope,
    tree: nope,
    show: nope,
    diff: nope,
    close() {},
    ...over,
  } as Harness;
}

const out: string[] = [];
const io = { out: (l: string) => void out.push(l) };
beforeEach(() => {
  out.length = 0;
});

const SUMMARY = {
  runId: 'r',
  seed: 1,
  personalityId: 'coder',
  epoch: 0,
  rootId: 'a'.repeat(64),
  contextHash: 'c',
  suiteVersion: 'v',
  trainTasks: 4,
  rootAlpha: 0.25,
  bestId: 'b'.repeat(64),
  bestAlpha: 1,
  generations: [
    {
      n: 1,
      parentId: 'a'.repeat(64),
      childId: 'b'.repeat(64),
      outcome: 'admitted' as const,
      alpha: 1,
      parentAlpha: 0.25,
      reason: null,
    },
  ],
  stopReason: 'generations' as const,
  costUsd: 0.5,
  mutatorCostUsd: 0.01,
  heldout: null,
  contenders: [],
  reanchored: [],
};

describe('runHarnessCommand', () => {
  it('climb passes flags through and prints a table', async () => {
    const climb = vi.fn(async () => SUMMARY);
    const code = await runHarnessCommand(
      [
        'climb',
        'coder',
        '--tasks',
        't.jsonl',
        '--expected',
        'e.jsonl',
        '--generations',
        '3',
        '--budget',
        '2',
      ],
      fakeHarness({ climb }),
      io,
    );
    expect(code).toBe(0);
    expect(climb).toHaveBeenCalledWith(
      'coder',
      expect.objectContaining({
        tasksPath: 't.jsonl',
        expectedPath: 'e.jsonl',
        generations: 3,
        budgetUsd: 2,
      }),
    );
    const text = out.join('\n');
    expect(text).toContain('gen  parent');
    expect(text).toContain('admitted');
    expect(text).toContain('Nothing was written to the live personality');
  });

  it('climb --json prints one document', async () => {
    const stdout: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    try {
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ climb: async () => SUMMARY }),
        io,
      );
    } finally {
      spy.mockRestore();
    }
    const doc = JSON.parse(stdout.join(''));
    expect(doc.ok).toBe(true);
    expect(doc.bestId).toBe('b'.repeat(64));
    expect(out).toEqual([]);
  });

  it('tree prints indented lineage with status and alpha', async () => {
    const node = (id: string, depth: number, status: string, alpha: number | null) => ({
      id: id.repeat(64),
      parentId: null,
      depth,
      status,
      statusReason: null,
      epoch: 0,
      opKind: depth ? 'expression.rewrite' : null,
      alpha,
      promotionState: 'none',
      live: depth === 0,
    });
    await runHarnessCommand(
      ['tree', 'coder'],
      fakeHarness({
        tree: async () => ({
          personalityId: 'coder',
          nodes: [node('a', 0, 'root', 0.25), node('b', 1, 'admitted', 0.75)] as never,
        }),
      }),
      io,
    );
    expect(out[0]).toMatch(/^aaaaaaaaaa root alpha 0\.250 \*live\*$/);
    expect(out[1]).toMatch(/^ {2}bbbbbbbbbb admitted expression\.rewrite alpha 0\.750$/);
  });

  it('diff renders a unified diff', async () => {
    await runHarnessCommand(
      ['diff', 'bbbbbbbb'],
      fakeHarness({
        diff: async () => ({
          a: 'a'.repeat(64),
          b: 'b'.repeat(64),
          changed: ['SOUL.md'],
          files: [{ path: 'SOUL.md', before: 'one\n', after: 'two\n' }],
        }),
      }),
      io,
    );
    const text = out.join('\n');
    expect(text).toContain('-one');
    expect(text).toContain('+two');
  });

  it('diff renders a new (empty-before) file and a missing final newline correctly', async () => {
    await runHarnessCommand(
      ['diff', 'bbbbbbbb'],
      fakeHarness({
        diff: async () => ({
          a: 'a'.repeat(64),
          b: 'b'.repeat(64),
          changed: ['skills/new.md', 'SOUL.md'],
          files: [
            { path: 'skills/new.md', before: null, after: 'hello\n' },
            { path: 'SOUL.md', before: 'one\n', after: 'one' },
          ],
        }),
      }),
      io,
    );
    const text = out.join('\n');
    expect(text).toContain('@@ -0,0 +1,1 @@');
    expect(text).toContain('+hello');
    expect(text).toContain('\\ No newline at end of file');
    expect(text).not.toContain('@@ -1,0');
  });

  it.each([
    ['error', 1],
    ['aborted', 130],
    ['generations', 0],
    ['budget', 0],
  ] as const)('climb stop %s exits %i and --json is unchanged', async (stopReason, code) => {
    const climb = async () => ({ ...SUMMARY, stopReason });
    expect(
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e'],
        fakeHarness({ climb }),
        io,
      ),
    ).toBe(code);
    const stdout: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => {
      stdout.push(String(c));
      return true;
    }) as never);
    expect(
      await runHarnessCommand(
        ['climb', 'coder', '--tasks', 't', '--expected', 'e', '--json'],
        fakeHarness({ climb }),
        io,
      ),
    ).toBe(code);
    expect(JSON.parse(stdout.join(''))).toMatchObject({ ok: true, stopReason });
  });

  it('send submits the variant and prints the approve command (plan 05 D4)', async () => {
    const send = vi.fn(async () => ({
      candidateId: 'c-1',
      variantId: 'v'.repeat(64),
      personalityId: 'coder',
      files: ['SOUL.md'],
      approve: 'ethos learning approve c-1 --override "held-out win recorded by ethos harness"',
    }));
    expect(
      await runHarnessCommand(
        ['send', 'vvvvvvvv', '--tasks', 't.jsonl', '--expected', 'e.jsonl'],
        fakeHarness({ send }),
        io,
      ),
    ).toBe(0);
    expect(send).toHaveBeenCalledWith('vvvvvvvv', {
      tasksPath: 't.jsonl',
      expectedPath: 'e.jsonl',
    });
    const text = out.join('\n');
    expect(text).toContain('submitted variant vvvvvvvvvv as candidate c-1');
    expect(text).toContain('SOUL.md');
    expect(text).toContain('Nothing was written to the live personality');
    expect(text).toContain('ethos learning approve c-1 --override');
  });

  it('send without --tasks/--expected lets the harness use the run that recorded the win; one flag alone is refused', async () => {
    const send = vi.fn(async () => ({
      candidateId: 'c-1',
      variantId: 'v'.repeat(64),
      personalityId: 'coder',
      files: ['SOUL.md'],
      approve: 'x',
    }));
    expect(await runHarnessCommand(['send', 'vvvvvvvv'], fakeHarness({ send }), io)).toBe(0);
    expect(send).toHaveBeenCalledWith('vvvvvvvv', undefined);
    await expect(
      runHarnessCommand(['send', 'vvvvvvvv', '--tasks', 't.jsonl'], fakeHarness({ send }), io),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('restore passes personality and variant and prints the approve command', async () => {
    const restore = vi.fn(async () => ({
      candidateId: 'c-2',
      variantId: 'r'.repeat(64),
      personalityId: 'coder',
      files: ['SOUL.md', 'toolset.yaml'],
      approve: `ethos learning approve c-2 --override "restore ancestor ${'r'.repeat(64)}"`,
    }));
    expect(
      await runHarnessCommand(
        ['restore', 'coder', 'rrrrrrrr', '--json'],
        fakeHarness({ restore }),
        io,
      ),
    ).toBe(0);
    expect(restore).toHaveBeenCalledWith('coder', 'rrrrrrrr');
    await expect(
      runHarnessCommand(['restore', 'coder'], fakeHarness({ restore }), io),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runHarnessCommand(['send'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('usage errors are INVALID_INPUT EthosErrors', async () => {
    await expect(runHarnessCommand(['climb', 'coder'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      runHarnessCommand(
        ['climb', 'coder', '--tasks', 'a', '--expected', 'b', '--generations', '0'],
        fakeHarness(),
        io,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(runHarnessCommand(['bogus'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runHarnessCommand(['init'], fakeHarness(), io)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});
