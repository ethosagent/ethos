import { EthosError } from '@ethosagent/types';
import { EVOLUTION_REFUSAL_CODES, evolutionRefusalStatus } from '@ethosagent/web-contracts';
import type { Harness } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { EvolutionRefusal, EvolutionService } from '../../services/evolution.service';

// Plan 05 Task F2: status-code mapping and the two-step restore, over a fake Harness.

const settings = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
  mutatorModel: '',
  maxGenerations: 5,
  childrenPerGeneration: 2,
  smokeTasks: 5,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 3,
  heldout: {
    perRun: 2,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    minVerifiedShare: 0.7,
    maxCostRatio: 1.25,
  },
};

const VARIANT = {
  id: 'v'.repeat(64),
  personalityId: 'coder',
  parentId: null,
  epoch: 0,
  origin: 'live',
  manifest: { 'SOUL.md': 'h', 'toolset.yaml': null, 'config.yaml': null },
  op: null,
  status: 'root',
  statusReason: null,
  promotionState: 'none',
  candidateId: null,
  createdAt: 't',
};

function make(harness: Partial<Harness>, over: { enabled?: boolean; approve?: Approve } = {}) {
  const approve = over.approve ?? vi.fn(async () => ({ ok: true as const, value: {} }));
  const closed = vi.fn();
  const svc = new EvolutionService({
    readSettings: async () => ({ ...settings, enabled: over.enabled ?? true }),
    personalities: {
      describe: (id) =>
        id === 'coder' ? { builtin: false } : id === 'researcher' ? { builtin: true } : null,
    },
    harness: async () => ({ ...harness, close: closed }) as unknown as Harness,
    learning: { approve },
  });
  return { svc, approve, closed };
}

type Approve = ConstructorParameters<typeof EvolutionService>[0]['learning']['approve'];

const refusal = (e: unknown) => {
  expect(e).toBeInstanceOf(EvolutionRefusal);
  const r = e as EvolutionRefusal;
  return { status: evolutionRefusalStatus[r.code], code: r.code };
};
const send = (refusalCode: string, cause = 'nope') =>
  new EthosError({ code: 'INVALID_INPUT', cause, action: 'a', details: { refusal: refusalCode } });

describe('EvolutionService status codes', () => {
  it('status: kill switch answers enabled:false without opening the archive', async () => {
    const opened = vi.fn();
    const svc = new EvolutionService({
      readSettings: async () => ({ ...settings, enabled: false }),
      personalities: { describe: () => ({ builtin: false }) },
      harness: async () => {
        opened();
        throw new Error('must not open');
      },
      learning: { approve: vi.fn() },
    });
    expect(await svc.status('coder')).toEqual({
      enabled: false,
      liveVariantId: null,
      runs: [],
      quota: { used: 0, max: 20 },
    });
    expect(opened).not.toHaveBeenCalled();
  });

  it('status: not opted in reads enabled:false; not_found and built_in refuse through the gate', async () => {
    const gate = (c: string) =>
      make({
        overview: async () => {
          throw send(c);
        },
      }).svc.status('x');
    expect((await gate('not_opted_in')).enabled).toBe(false);
    expect(refusal(await gate('not_found').catch((e) => e))).toEqual({
      status: 404,
      code: 'not_found',
    });
    expect(refusal(await gate('built_in').catch((e) => e))).toEqual({
      status: 409,
      code: 'built_in',
    });
  });

  it('status: opted in returns the overview', async () => {
    const { svc } = make({
      overview: async () => ({
        personalityId: 'coder',
        liveVariantId: 'v1',
        runs: [],
        quota: { used: 2, max: 20 },
      }),
    });
    expect(await svc.status('coder')).toMatchObject({ enabled: true, liveVariantId: 'v1' });
  });

  it.each(EVOLUTION_REFUSAL_CODES)('details.refusal %s maps to its table status', async (code) => {
    const { svc } = make({
      lineage: async () => {
        throw send(code);
      },
    });
    expect(refusal(await svc.tree({ personalityId: 'coder' }).catch((e) => e))).toEqual({
      status: code === 'not_found' || code === 'no_parent' ? 404 : 409,
      code,
    });
  });

  it('gate refusals (kill switch, built-in, not opted in) map from details.refusal alone', async () => {
    for (const code of ['evolution_disabled', 'built_in', 'not_opted_in'] as const) {
      const { svc } = make({
        lineage: async () => {
          throw send(code);
        },
      });
      expect(refusal(await svc.tree({ personalityId: 'g' }).catch((e) => e)).code).toBe(code);
    }
  });

  it('rethrows an error without a known details.refusal (never guesses from err.code)', async () => {
    for (const err of [
      new EthosError({ code: 'CONFIG_INVALID', cause: 'x', action: 'y' }),
      send('something_new'),
      new Error('boom'),
    ]) {
      const { svc } = make({
        lineage: async () => {
          throw err;
        },
      });
      await expect(svc.tree({ personalityId: 'g' })).rejects.toBe(err);
    }
  });

  it('variant and diff: unknown id is 404, an ambiguous prefix 409; the harness is always closed', async () => {
    const { svc, closed } = make({
      detail: async () => {
        throw send('variant_not_found');
      },
      diff: async () => {
        throw send('ambiguous_variant');
      },
    });
    expect(refusal(await svc.variant('zzzzzz').catch((e) => e))).toEqual({
      status: 404,
      code: 'not_found',
    });
    expect(refusal(await svc.diff({ a: 'abc123' }).catch((e) => e))).toEqual({
      status: 409,
      code: 'ambiguous_variant',
    });
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it('send: refusal codes carry through, with the reason', async () => {
    const mk = (c: string) =>
      make({
        send: async () => {
          throw send(c, 'mean delta 0.01 < 0.03');
        },
      });
    for (const code of ['no_heldout_win', 'already_sent', 'live_drifted', 'surface']) {
      expect(
        refusal(
          await mk(code)
            .svc.send('v')
            .catch((e) => e),
        ),
      ).toEqual({ status: 409, code });
    }
    const r = await mk('no_heldout_win')
      .svc.send('v')
      .catch((e) => e);
    expect((r as EvolutionRefusal).reasons).toEqual(['mean delta 0.01 < 0.03']);
    const missing = make({
      send: async () => {
        throw send('no_suite', 'no suite');
      },
    });
    expect(refusal(await missing.svc.send('v').catch((e) => e))).toEqual({
      status: 409,
      code: 'no_suite',
    });
  });

  it('send passes no suite paths (the run that recorded the win supplies them) and returns the candidate id', async () => {
    const sendFn = vi.fn(async () => ({
      candidateId: 'c-1',
      variantId: 'v',
      personalityId: 'coder',
      files: [],
      approve: '',
    }));
    const { svc } = make({ send: sendFn });
    expect(await svc.send('v')).toEqual({ candidateId: 'c-1' });
    expect(sendFn).toHaveBeenCalledWith('v');
  });

  it('error mapping: no parent 404, variant of another personality 404, malformed constitution 409 config_invalid', async () => {
    const withRefusal = (code: string, refusalCode: string) =>
      make({
        diff: async () => {
          throw new EthosError({
            code: code as 'INVALID_INPUT',
            cause: 'x',
            action: 'y',
            details: { refusal: refusalCode },
          });
        },
      });
    expect(
      refusal(
        await withRefusal('INVALID_INPUT', 'no_parent')
          .svc.diff({ a: 'v' })
          .catch((e) => e),
      ),
    ).toEqual({ status: 404, code: 'no_parent' });
    expect(
      refusal(
        await withRefusal('INVALID_INPUT', 'variant_mismatch')
          .svc.diff({ a: 'v' })
          .catch((e) => e),
      ),
    ).toEqual({ status: 404, code: 'not_found' });
    for (const enabled of [true, false]) {
      const bad = make(
        {
          restore: async () => {
            throw new EthosError({
              code: 'CONFIG_INVALID',
              cause: 'constitution malformed',
              action: 'fix',
              details: { refusal: 'config_invalid' },
            });
          },
          detail: async () => ({ variant: VARIANT }) as never,
        },
        { enabled },
      );
      expect(
        refusal(
          await bad.svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'c' }).catch((e) => e),
        ),
      ).toEqual({ status: 409, code: 'config_invalid' });
    }
  });

  it('no harness factory: every call is 409 unavailable', async () => {
    const svc = new EvolutionService({
      readSettings: async () => settings,
      personalities: { describe: () => ({ builtin: false }) },
      learning: { approve: vi.fn() },
    });
    expect(refusal(await svc.metrics('coder').catch((e) => e))).toEqual({
      status: 409,
      code: 'unavailable',
    });
  });
});

describe('EvolutionService.restore', () => {
  const restoreHarness = (): Partial<Harness> => ({
    detail: async () => ({ variant: VARIANT }) as never,
    restore: async () => ({
      candidateId: 'c-9',
      variantId: VARIANT.id,
      personalityId: 'coder',
      files: ['SOUL.md'],
      approve: '',
    }),
  });

  it('submits then approves with an override reason naming the variant', async () => {
    const restoreFn = vi.fn(restoreHarness().restore as never);
    const { svc, approve } = make({ ...restoreHarness(), restore: restoreFn });
    expect(
      await svc.restore({ variantId: 'vvvvvv', reason: 'regressed', decidedBy: 'web' }),
    ).toEqual({ candidateId: 'c-9', approved: true });
    expect(restoreFn).toHaveBeenCalledWith('coder', VARIANT.id, { origin: 'web', actor: 'web' });
    expect(approve).toHaveBeenCalledWith({
      candidateId: 'c-9',
      decidedBy: 'web',
      override: { reason: `restore ancestor ${VARIANT.id}: regressed` },
    });
  });

  it('stale at approve is 409 stale; another refusal leaves it pending (approved:false)', async () => {
    const stale = make(restoreHarness(), {
      approve: vi.fn(async () => ({
        ok: false as const,
        code: 'stale' as const,
        reason: 'live moved',
      })),
    });
    expect(
      refusal(
        await stale.svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'web' }).catch((e) => e),
      ),
    ).toEqual({ status: 409, code: 'stale' });
    const pending = make(restoreHarness(), {
      approve: vi.fn(async () => ({
        ok: false as const,
        code: 'override_required' as const,
        reason: 'x',
      })),
    });
    expect(await pending.svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'web' })).toEqual({
      candidateId: 'c-9',
      approved: false,
    });
  });

  it.each([
    ['invalid', 409, 'surface'],
    ['locked', 409, 'locked'],
    ['live_edited', 409, 'live_edited'],
    ['not_found', 404, 'not_found'],
    ['not_promotable', 409, 'not_eligible'],
  ] as const)('approve refusing %s is %i %s', async (code, status, wire) => {
    const { svc } = make(restoreHarness(), {
      approve: vi.fn(async () => ({ ok: false as const, code, reason: `why ${code}` })) as never,
    });
    const r = await svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'web' }).catch((e) => e);
    expect(refusal(r)).toEqual({ status, code: wire });
    expect((r as EvolutionRefusal).reasons).toEqual([`why ${code}`]);
  });

  it.each(['override_required', 'replay_unavailable', 'replay_failed', 'not_replayable'] as const)(
    'approve refusing %s leaves the candidate pending (approved:false)',
    async (code) => {
      const { svc } = make(restoreHarness(), {
        approve: vi.fn(async () => ({ ok: false as const, code, reason: 'x' })) as never,
      });
      expect(await svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'web' })).toEqual({
        candidateId: 'c-9',
        approved: false,
      });
    },
  );

  it('a restore refusal never reaches approve', async () => {
    const { svc, approve } = make({
      ...restoreHarness(),
      restore: async () => {
        throw send('already_live', 'already live');
      },
    });
    expect(
      refusal(await svc.restore({ variantId: 'v', reason: 'r', decidedBy: 'web' }).catch((e) => e)),
    ).toEqual({ status: 409, code: 'already_live' });
    expect(approve).not.toHaveBeenCalled();
  });
});
