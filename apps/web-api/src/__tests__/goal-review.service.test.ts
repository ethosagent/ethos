import type {
  ExecutableCheck,
  Goal,
  GoalCheckDraft,
  GoalCheckLock,
  VerifierSpec,
} from '@ethosagent/types';
import { canonicalJson, ReviewServiceError, sha256Hex } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  GoalReviewApiError,
  type GoalReviewPort,
  GoalReviewWebService,
  REVIEW_ERROR_HTTP,
} from '../services/goal-review.service';

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const WEAK: ExecutableCheck = { id: 'w1', kind: 'command', description: 'exits 0', run: 'true' };
const HTTP: ExecutableCheck = {
  id: 'h1',
  kind: 'http',
  description: 'health',
  method: 'GET',
  url: 'https://example.com/health',
  expectStatus: 200,
};

const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});

function draftOf(s: VerifierSpec, rev = 1): GoalCheckDraft {
  return {
    goalId: 'g1',
    rev,
    spec: s,
    draftSha256: sha256Hex(canonicalJson(s)),
    draftedBy: 'agent',
    notes: null,
    createdAt: 1,
  };
}

const goal = { id: 'g1', status: 'awaiting_approval' } as unknown as Goal;
const NO_READS = { getAttempts: () => [], getEvents: () => [], listEvidence: () => [] };

function setup(opts?: {
  draft?: GoalCheckDraft | null;
  lock?: GoalCheckLock | null;
  docker?: boolean;
  review?: Partial<GoalReviewPort>;
  alreadyPassing?: string[];
  status?: Goal['status'];
  attempts?: number;
  origin?: string;
}) {
  const drafts: GoalCheckDraft[] =
    opts?.draft === null ? [] : [opts?.draft ?? draftOf(spec(STRONG))];
  const saveDraft = vi.fn((i: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft => {
    const saved = { ...i, rev: drafts.length + 1, createdAt: 2 };
    drafts.push(saved);
    return saved;
  });
  const review: GoalReviewPort = {
    approveDraft: vi.fn(async () => ({ payloadSha256: 'p' }) as unknown as GoalCheckLock),
    rejectDraft: vi.fn(async () => goal),
    decideReview: vi.fn(async () => goal),
    markReviewStarted: vi.fn(),
    reopen: vi.fn(),
    ...opts?.review,
  };
  const svc = new GoalReviewWebService({
    store: {
      get: (id) =>
        id === 'g1'
          ? {
              ...goal,
              status: opts?.status ?? 'awaiting_approval',
              ...(opts?.origin ? { origin: opts.origin } : {}),
            }
          : null,
      ...NO_READS,
      getAttempts: () => Array.from({ length: opts?.attempts ?? 0 }, () => ({}) as never),
      latestDraft: () => drafts.at(-1) ?? null,
      getLock: () => opts?.lock ?? null,
      saveDraft,
    },
    review,
    dockerAvailable: async () => opts?.docker ?? true,
    alreadyPassing: () => opts?.alreadyPassing ?? [],
    configuredDrivers: () => new Set(['sqlite']),
  });
  return { svc, review, saveDraft, drafts };
}

describe('GoalReviewWebService error mapping', () => {
  const cases: Array<[ConstructorParameters<typeof ReviewServiceError>[0], number, string]> = [
    ['conflict', 409, 'CONFLICT'],
    ['bad_state', 409, 'CONFLICT'],
    ['lock_mismatch', 409, 'CONFLICT'],
    ['forbidden', 403, 'FORBIDDEN'],
    ['weak_spec', 422, 'UNPROCESSABLE_CONTENT'],
    ['not_found', 404, 'NOT_FOUND'],
  ];
  it.each(cases)('approve maps %s to %i %s', async (code, status, orpc) => {
    const { svc } = setup({
      review: {
        approveDraft: async () => {
          throw new ReviewServiceError(code, `boom ${code}`);
        },
      },
    });
    const draft = draftOf(spec(STRONG));
    const err = await svc
      .approve({ id: 'g1', rev: 1, draftSha256: draft.draftSha256 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoalReviewApiError);
    expect(err).toMatchObject({
      status,
      orpcCode: orpc,
      reviewCode: code,
      message: `boom ${code}`,
    });
  });

  it('the table covers every ReviewErrorCode', () => {
    expect(Object.keys(REVIEW_ERROR_HTTP).sort()).toEqual(
      [
        'bad_state',
        'conflict',
        'forbidden',
        'lock_mismatch',
        'not_found',
        'unavailable',
        'weak_spec',
      ].sort(),
    );
    expect(REVIEW_ERROR_HTTP.unavailable).toEqual({ orpcCode: 'SERVICE_UNAVAILABLE', status: 503 });
  });

  it('a code the table does not know fails closed as a 500, never a success', async () => {
    const { svc } = setup({
      review: {
        approveDraft: async () => {
          throw new ReviewServiceError('brand_new_code' as never, 'x');
        },
      },
    });
    const err = await svc
      .approve({ id: 'g1', rev: 1, draftSha256: draftOf(spec(STRONG)).draftSha256 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoalReviewApiError);
    expect(err).toMatchObject({ status: 500, orpcCode: 'INTERNAL_SERVER_ERROR' });
  });

  it('the not-found and edit-refusal paths read the same table', async () => {
    const { svc } = setup({ status: 'running' });
    await expect(svc.get('nope')).rejects.toMatchObject({
      status: REVIEW_ERROR_HTTP.not_found.status,
      orpcCode: REVIEW_ERROR_HTTP.not_found.orpcCode,
    });
    await expect(svc.edit({ id: 'g1', spec: spec(STRONG) })).rejects.toMatchObject({
      status: REVIEW_ERROR_HTTP.bad_state.status,
      orpcCode: REVIEW_ERROR_HTTP.bad_state.orpcCode,
    });
  });

  it('an unexpected error is not swallowed', async () => {
    const { svc } = setup({
      review: {
        rejectDraft: async () => {
          throw new TypeError('db gone');
        },
      },
    });
    await expect(svc.reject({ id: 'g1', reason: '', runUnverified: false })).rejects.toThrow(
      'db gone',
    );
  });
});

describe('GoalReviewWebService.approve', () => {
  it('passes the shown rev and hash, via web, as operator', async () => {
    const { svc, review } = setup();
    const d = draftOf(spec(STRONG));
    await svc.approve({ id: 'g1', rev: 1, draftSha256: d.draftSha256, acknowledgeWeak: true });
    expect(review.approveDraft).toHaveBeenCalledWith({
      goalId: 'g1',
      rev: 1,
      draftSha256: d.draftSha256,
      actor: 'web',
      via: 'web',
      operator: true,
      acknowledgeWeak: true,
    });
  });
});

describe('GoalReviewWebService.get warnings', () => {
  it('flags a weak spec, missing docker and an already-passing check up front', async () => {
    const { svc } = setup({
      draft: draftOf(spec(WEAK)),
      docker: false,
      alreadyPassing: ['w1'],
    });
    const out = await svc.get('g1');
    expect(out.tier).toBe('T0');
    expect(out.lock).toBeNull();
    expect(out.strengths).toEqual({ w1: 'weak' });
    expect(out.warnings).toEqual(['weak_spec', 'docker_unavailable', 'already_passing:w1']);
  });

  it('checks.get warnings include workspace_modified for an upgraded goal', async () => {
    const { svc } = setup({ attempts: 2 });
    expect((await svc.get('g1')).warnings).toEqual(['workspace_modified:2']);
    const { svc: fresh } = setup();
    expect((await fresh.get('g1')).warnings).toEqual([]);
  });

  it('returns the renderer lines of every check, secret references unresolved', async () => {
    const t2: ExecutableCheck = {
      id: 'x1',
      kind: 'command',
      description: 'd',
      run: 'node check.js',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
      env: { TOKEN: '${secrets:PROD_TOKEN}' },
      timeoutSec: 900,
    };
    const { svc } = setup({ draft: draftOf(spec(t2, HTTP)) });
    const { facts } = await svc.get('g1');
    expect(facts.x1).toContain('node check.js');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
    expect(facts.x1).toContain('env TOKEN=${secrets:PROD_TOKEN}');
    expect(facts.x1).toContain('timeout 900s');
    expect(facts.h1?.[0]).toBe('GET https://example.com/health');
  });

  it('is quiet for a strong spec with docker', async () => {
    const { svc } = setup();
    expect((await svc.get('g1')).warnings).toEqual([]);
  });

  it('does not ask for docker when no check needs a sandbox', async () => {
    const { svc } = setup({ draft: draftOf(spec(HTTP, STRONG)), docker: false });
    expect((await svc.get('g1')).warnings).toContain('docker_unavailable');
    const only = setup({ draft: draftOf(spec({ ...HTTP, id: 'h2' })), docker: false });
    expect((await only.svc.get('g1')).warnings).not.toContain('docker_unavailable');
  });

  it('a goal with no draft answers tier T0 and no warnings', async () => {
    const { svc } = setup({ draft: null });
    expect(await svc.get('g1')).toMatchObject({
      draft: null,
      lock: null,
      tier: 'T0',
      strengths: {},
      facts: {},
      warnings: [],
    });
  });

  it('puts the T2 trigger list on the wire, with and without a draft', async () => {
    const { T2_TRIGGERS } = await import('@ethosagent/wiring');
    expect((await setup().svc.get('g1')).t2Triggers).toEqual([...T2_TRIGGERS]);
    expect((await setup({ draft: null }).svc.get('g1')).t2Triggers).toEqual([...T2_TRIGGERS]);
  });

  it('an unknown goal is a 404', async () => {
    const { svc } = setup();
    await expect(svc.get('nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('GoalReviewWebService.edit', () => {
  it('saves a validated, normalized spec as a new operator draft', async () => {
    const { svc, saveDraft } = setup();
    const out = await svc.edit({ id: 'g1', spec: spec(STRONG, { ...WEAK, id: 'w2' }) });
    expect(out.draft.rev).toBe(2);
    expect(saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ goalId: 'g1', draftedBy: 'operator' }),
    );
    const saved = saveDraft.mock.calls[0]?.[0];
    expect(saved?.draftSha256).toBe(sha256Hex(canonicalJson(saved?.spec)));
  });

  it('refuses an invalid spec with 400 and the issues', async () => {
    const { svc, saveDraft } = setup();
    const bad = spec({ ...STRONG, run: '' });
    await expect(svc.edit({ id: 'g1', spec: bad })).rejects.toMatchObject({
      status: 400,
      orpcCode: 'BAD_REQUEST',
    });
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('refuses allowPrivateNetwork on a mission goal with mission_private_network_use_grant', async () => {
    const { svc, saveDraft } = setup({ origin: 'mission:m1' });
    await expect(
      svc.edit({ id: 'g1', spec: spec({ ...HTTP, allowPrivateNetwork: true }) }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('mission_private_network_use_grant'),
    });
    expect(saveDraft).not.toHaveBeenCalled();
    const plain = setup();
    await plain.svc.edit({ id: 'g1', spec: spec({ ...HTTP, allowPrivateNetwork: true }) });
    expect(plain.saveDraft).toHaveBeenCalled();
  });

  it('lists at most 5 issues of an invalid spec, joined by "; " (M9)', async () => {
    const { svc } = setup();
    const bad = spec(
      ...Array.from({ length: 12 }, (_, i) => ({ ...STRONG, id: `c${i}`, run: '' })),
    );
    const err = await svc.edit({ id: 'g1', spec: bad }).catch((e: unknown) => e);
    const message = String((err as Error).message);
    expect(message).toMatch(/^checks are invalid: /);
    expect(message.slice('checks are invalid: '.length).split('; ')).toHaveLength(5);
  });

  it('refuses once the goal is not parked, and once it is locked', async () => {
    const running = setup({ status: 'running' });
    await expect(running.svc.edit({ id: 'g1', spec: spec(STRONG) })).rejects.toMatchObject({
      status: 409,
    });
    const locked = setup({ lock: {} as GoalCheckLock });
    await expect(locked.svc.edit({ id: 'g1', spec: spec(STRONG) })).rejects.toMatchObject({
      status: 409,
    });
    expect(running.saveDraft).not.toHaveBeenCalled();
    expect(locked.saveDraft).not.toHaveBeenCalled();
  });
});

describe('GoalReviewWebService.reject', () => {
  it('forwards run-unverified and cancel to the one review service', async () => {
    const { svc, review } = setup();
    await svc.reject({ id: 'g1', reason: 'nope', runUnverified: true });
    expect(review.rejectDraft).toHaveBeenCalledWith({
      goalId: 'g1',
      reason: 'nope',
      runUnverified: true,
      actor: 'web',
      via: 'web',
    });
  });
});

describe('GoalReviewWebService.routedBy (a goal is reviewed on its OWNING loop)', () => {
  const teamGoal = { ...goal, personalityId: 'team-member' } as unknown as Goal;
  const portOf = (): GoalReviewPort => ({
    approveDraft: vi.fn(async () => ({ payloadSha256: 'p' }) as unknown as GoalCheckLock),
    rejectDraft: vi.fn(async () => teamGoal),
    decideReview: vi.fn(async () => teamGoal),
    markReviewStarted: vi.fn(),
    reopen: vi.fn(async () => teamGoal),
  });

  function routed() {
    const main = portOf();
    const team = portOf();
    const svc = new GoalReviewWebService({
      store: {
        get: (id) => (id === 'g1' ? teamGoal : null),
        ...NO_READS,
        latestDraft: () => draftOf(spec(STRONG)),
        getLock: () => null,
        saveDraft: vi.fn() as never,
      },
      review: main,
      dockerAvailable: async () => true,
      configuredDrivers: () => new Set(),
    }).routedBy(async (personalityId) =>
      personalityId === 'team-member' ? { review: team } : undefined,
    );
    return { svc, main, team };
  }

  it('approve and reject go to the team loop that owns the goal, not the main one', async () => {
    const { svc, main, team } = routed();
    await svc.approve({ id: 'g1', rev: 1, draftSha256: 'x' });
    await svc.reject({ id: 'g1', reason: 'no', runUnverified: false });
    expect(team.approveDraft).toHaveBeenCalledTimes(1);
    expect(team.rejectDraft).toHaveBeenCalledTimes(1);
    expect(main.approveDraft).not.toHaveBeenCalled();
    expect(main.rejectDraft).not.toHaveBeenCalled();
  });

  it('a review decision goes to the team loop that owns the goal', async () => {
    const { svc, main, team } = routed();
    await svc.decide({ id: 'g1', kind: 'accept', note: 'ok' });
    expect(team.decideReview).toHaveBeenCalledTimes(1);
    expect(main.decideReview).not.toHaveBeenCalled();
  });

  it('a goal no team owns stays on the main review service', async () => {
    const main = portOf();
    const svc = new GoalReviewWebService({
      store: {
        get: () => goal,
        ...NO_READS,
        latestDraft: () => null,
        getLock: () => null,
        saveDraft: vi.fn() as never,
      },
      review: main,
      dockerAvailable: async () => true,
      configuredDrivers: () => new Set(),
    }).routedBy(async () => undefined);
    await svc.approve({ id: 'g1', rev: 1, draftSha256: 'x' });
    expect(main.approveDraft).toHaveBeenCalledTimes(1);
  });
});
