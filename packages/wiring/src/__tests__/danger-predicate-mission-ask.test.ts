// Missions P2 task 2.3a — the `missionAsk` seam on `createDangerPredicate`. Pins every consult point
// (and every point that must NOT consult) plus "absent option: behaviour identical".
import type { BeforeToolCallPayload, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  type CreateDangerPredicateOptions,
  createDangerPredicate,
  type MissionAsk,
  type SmartVerdict,
} from '../danger-predicate';

const call = (toolName: string, args: unknown = {}): BeforeToolCallPayload => ({
  sessionId: 's',
  toolCallId: 'tc',
  toolName,
  args,
});
const person = (approvalMode: 'manual' | 'smart' | 'off'): PersonalityConfig => ({
  id: 'p',
  name: 'P',
  safety: { approvalMode },
});
const smart = (decision: SmartVerdict['decision']) => async (): Promise<SmartVerdict> => ({
  decision,
  reason: 'why',
});

interface Case {
  name: string;
  payload: BeforeToolCallPayload;
  opts: CreateDangerPredicateOptions;
}

// Every existing branch of the predicate, with the result it returns today.
const BRANCHES: Array<Case & { expected: string | null }> = [
  {
    name: 'hardline',
    payload: call('terminal', { command: 'rm -rf /' }),
    opts: { getPersonality: () => person('off'), allowAutoApproveDangerousTools: true },
    expected: expect.stringMatching(/./) as unknown as string,
  },
  {
    name: 'command substitution',
    payload: call('terminal', { command: 'echo $(whoami)' }),
    opts: { getPersonality: () => person('manual') },
    expected: expect.stringContaining('requires explicit approval') as unknown as string,
  },
  {
    name: 'human-only tool',
    payload: call('apply_remedy'),
    opts: { getPersonality: () => person('manual') },
    expected: 'apply_remedy requires explicit approval',
  },
  {
    name: 'unflagged tool',
    payload: call('read_file'),
    opts: { getPersonality: () => person('manual') },
    expected: null,
  },
  {
    name: 'off + flag',
    payload: call('call'),
    opts: {
      alwaysAsk: ['call'],
      getPersonality: () => person('off'),
      allowAutoApproveDangerousTools: true,
    },
    expected: null,
  },
  {
    name: 'off without flag',
    payload: call('call'),
    opts: { alwaysAsk: ['call'], getPersonality: () => person('off') },
    expected: 'call requires explicit approval',
  },
  {
    name: 'smart approve',
    payload: call('write_file'),
    opts: { getPersonality: () => person('smart'), smartApprove: smart('approve') },
    expected: null,
  },
  {
    name: 'smart deny',
    payload: call('write_file'),
    opts: { getPersonality: () => person('smart'), smartApprove: smart('deny') },
    expected: 'denied by reviewer: why',
  },
  {
    name: 'smart ask',
    payload: call('write_file'),
    opts: { getPersonality: () => person('smart'), smartApprove: smart('ask') },
    expected: 'write_file requires explicit approval',
  },
  {
    name: 'smart without callback',
    payload: call('write_file'),
    opts: { getPersonality: () => person('smart') },
    expected: 'write_file requires explicit approval',
  },
  {
    name: 'manual',
    payload: call('call'),
    opts: { alwaysAsk: ['call'], getPersonality: () => person('manual') },
    expected: 'call requires explicit approval',
  },
  {
    name: 'riskClassifier',
    payload: call('desktop_click'),
    opts: { riskClassifiers: [async () => 'risky click'] },
    expected: 'risky click',
  },
];

describe('createDangerPredicate missionAsk: absent option', () => {
  it.each(BRANCHES)('$name: identical with and without a pass-through missionAsk', async (c) => {
    const bare = await createDangerPredicate(c.opts)(c.payload);
    expect(bare).toEqual(c.expected);
    // A `pass` verdict is the existing return on every branch.
    const ask: MissionAsk = vi.fn(async () => ({ verdict: 'pass' as const }));
    const withPass = await createDangerPredicate({ ...c.opts, missionAsk: ask })(c.payload);
    expect(withPass).toEqual(bare);
  });
});

describe('createDangerPredicate missionAsk: never consulted', () => {
  const never: Array<[string, Case]> = [
    [
      'hardline',
      {
        name: 'h',
        payload: call('terminal', { command: 'rm -rf /' }),
        opts: { getPersonality: () => person('manual') },
      },
    ],
    [
      'command substitution',
      {
        name: 'c',
        payload: call('terminal', { command: 'echo $(whoami)' }),
        opts: { getPersonality: () => person('manual') },
      },
    ],
    [
      'apply_remedy (manual)',
      {
        name: 'a',
        payload: call('apply_remedy'),
        opts: { getPersonality: () => person('manual') },
      },
    ],
    [
      'apply_remedy (smart, reviewer would approve)',
      {
        name: 'a2',
        payload: call('apply_remedy'),
        opts: { getPersonality: () => person('smart'), smartApprove: smart('approve') },
      },
    ],
    [
      'off + allowAutoApprove (answered null before missionAsk)',
      {
        name: 'o',
        payload: call('call'),
        opts: {
          alwaysAsk: ['call'],
          getPersonality: () => person('off'),
          allowAutoApproveDangerousTools: true,
        },
      },
    ],
    [
      'smart approve',
      {
        name: 's',
        payload: call('write_file'),
        opts: { getPersonality: () => person('smart'), smartApprove: smart('approve') },
      },
    ],
    [
      'unflagged call',
      { name: 'u', payload: call('read_file'), opts: { getPersonality: () => person('manual') } },
    ],
  ];
  it.each(never)('%s', async (_n, c) => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const expected = await createDangerPredicate(c.opts)(c.payload);
    const got = await createDangerPredicate({ ...c.opts, missionAsk })(c.payload);
    expect(got).toEqual(expected);
    expect(missionAsk).not.toHaveBeenCalled();
  });

  it('smart deny: denied, missionAsk not called, onSmartDeny called once', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const onSmartDeny = vi.fn();
    const pred = createDangerPredicate({
      getPersonality: () => person('smart'),
      smartApprove: smart('deny'),
      missionAsk,
      onSmartDeny,
    });
    expect(await pred(call('write_file'))).toBe('denied by reviewer: why');
    expect(missionAsk).not.toHaveBeenCalled();
    expect(onSmartDeny).toHaveBeenCalledTimes(1);
    expect(onSmartDeny).toHaveBeenCalledWith(call('write_file'), 'why');
  });

  it('a throwing onSmartDeny still returns the denial', async () => {
    const pred = createDangerPredicate({
      getPersonality: () => person('smart'),
      smartApprove: smart('deny'),
      onSmartDeny: () => {
        throw new Error('boom');
      },
    });
    expect(await pred(call('write_file'))).toBe('denied by reviewer: why');
  });

  it('an async-rejecting onSmartDeny is swallowed: denial returned, no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listener = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', listener);
    try {
      const pred = createDangerPredicate({
        getPersonality: () => person('smart'),
        smartApprove: smart('deny'),
        onSmartDeny: async () => {
          throw new Error('async boom');
        },
      });
      expect(await pred(call('write_file'))).toBe('denied by reviewer: why');
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('a risk classifier failure is never put to missionAsk (refused, not auto-allowed)', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const pred = createDangerPredicate({
      getPersonality: () => person('manual'),
      riskClassifiers: [
        async () => {
          throw new Error('classifier down');
        },
      ],
      missionAsk,
    });
    expect(await pred(call('browser_click'))).toBe('risk classifier failed: classifier down');
    expect(missionAsk).not.toHaveBeenCalled();
  });
});

describe('createDangerPredicate missionAsk: consulted', () => {
  const manual = (missionAsk: MissionAsk): CreateDangerPredicateOptions => ({
    alwaysAsk: ['call'],
    getPersonality: () => person('manual'),
    missionAsk,
  });

  it('manual + allow -> null, receiving the payload and the danger reason', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    expect(await createDangerPredicate(manual(missionAsk))(call('call'))).toBeNull();
    expect(missionAsk).toHaveBeenCalledWith(call('call'), 'call requires explicit approval');
  });

  it('manual + refuse -> "out of mission grant: <why>"', async () => {
    const missionAsk: MissionAsk = async () => ({ verdict: 'refuse', why: 'class not granted' });
    expect(await createDangerPredicate(manual(missionAsk))(call('call'))).toBe(
      'out of mission grant: class not granted',
    );
  });

  it('manual + pass -> the existing danger reason', async () => {
    const missionAsk: MissionAsk = async () => ({ verdict: 'pass' });
    expect(await createDangerPredicate(manual(missionAsk))(call('call'))).toBe(
      'call requires explicit approval',
    );
  });

  it('missionAsk throws -> refused (fail closed)', async () => {
    const missionAsk: MissionAsk = async () => {
      throw new Error('store down');
    };
    expect(await createDangerPredicate(manual(missionAsk))(call('call'))).toBe(
      'out of mission grant: mission ask failed',
    );
  });

  it('smart ask -> missionAsk decides', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const pred = createDangerPredicate({
      getPersonality: () => person('smart'),
      smartApprove: smart('ask'),
      missionAsk,
    });
    expect(await pred(call('write_file'))).toBeNull();
    expect(missionAsk).toHaveBeenCalledTimes(1);
  });

  it('smart without a callback behaves as manual -> missionAsk decides', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const pred = createDangerPredicate({ getPersonality: () => person('smart'), missionAsk });
    expect(await pred(call('write_file'))).toBeNull();
    expect(missionAsk).toHaveBeenCalledTimes(1);
  });

  it('off WITHOUT the unattended capability behaves as manual -> missionAsk decides', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const pred = createDangerPredicate({
      alwaysAsk: ['call'],
      getPersonality: () => person('off'),
      missionAsk,
    });
    expect(await pred(call('call'))).toBeNull();
    expect(missionAsk).toHaveBeenCalledTimes(1);
  });

  it('riskClassifier reason goes through missionAsk too', async () => {
    const missionAsk: MissionAsk = async () => ({ verdict: 'refuse', why: 'no' });
    const pred = createDangerPredicate({
      riskClassifiers: [async () => 'risky click'],
      missionAsk,
    });
    expect(await pred(call('desktop_click'))).toBe('out of mission grant: no');
  });
});
