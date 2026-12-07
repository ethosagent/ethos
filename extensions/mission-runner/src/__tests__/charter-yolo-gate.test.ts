import type { Constitution, MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution } from '../charter';
import { acceptanceWith, makeService, OWNER } from './fixtures';

const yolo = acceptanceWith(() => {});

// Audit appendix A: the allowYolo gate is level-independent. `maxAvailableLevel` is the test seam
// that lets L2-L4 charters through the level cap; MAX_AVAILABLE_LEVEL itself is unchanged.
describe.each([0, 1, 2, 3, 4] as const)('charter yolo gate at level %i', (level) => {
  const charter = {
    id: 'm1',
    title: 'T',
    personality: 'engineer',
    outcome: 'an outcome',
    level,
    mode: 'yolo',
    versions: [{ id: 'v0', done_when: 'works' }],
    grant: {},
    stop: { ends_on: '2027-03-01' },
  } satisfies MissionCharter;
  const on: Constitution = { missions: { enabled: true, allowYolo: true, maxLevel: 4 } };
  const off: Constitution = { missions: { enabled: true, allowYolo: false, maxLevel: 4 } };
  const env = { maxAvailableLevel: 4 };

  // Other constitution checks (a sandbox for L1+) are not under test here: only these two codes.
  const codes = (c: MissionCharter, k: Constitution) =>
    checkCharterAgainstConstitution(c, k, env).map((i) => i.code);

  it('allowYolo on: a yolo charter is not refused for yolo or level', () => {
    expect(codes(charter, on)).not.toContain('yolo_not_allowed');
    expect(codes(charter, on)).not.toContain('level_not_available');
  });

  it('allowYolo off: a yolo charter is refused yolo_not_allowed; a standard one is not', () => {
    expect(codes(charter, off)).toContain('yolo_not_allowed');
    expect(codes({ ...charter, mode: 'standard' }, off)).not.toContain('yolo_not_allowed');
  });
});

describe('charter yolo gate', () => {
  it('save is refused without allowYolo', async () => {
    const { service, storage } = makeService({
      constitution: { missions: { enabled: true, maxLevel: 4 } },
    });
    const r = await service.save({ yaml: yolo, actor: OWNER });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.code).toBe('yolo_not_allowed');
    expect(await storage.exists('/home/.ethos/missions/auth-flow-local/charter.yaml')).toBe(false);
  });

  it('save is accepted with allowYolo', async () => {
    const { service, storage, store } = makeService();
    const r = await service.save({ yaml: yolo, actor: OWNER });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(await storage.exists('/home/.ethos/missions/auth-flow-local/charter.yaml')).toBe(true);
    expect(store.getMission('auth-flow-local')?.mode).toBe('yolo');
  });

  it('flag turned off after save: the next revalidate pauses with a state_changed event by system', async () => {
    const { service, store, setConstitution } = makeService();
    await service.save({ yaml: yolo, actor: OWNER });
    store.updateMission('auth-flow-local', { state: 'active' });
    setConstitution({
      missions: { enabled: true, allowYolo: false, maxLevel: 4, maxUsdPerDay: 100 },
    });
    const r = await service.revalidate('auth-flow-local');
    expect(r.ok).toBe(false);
    const m = store.getMission('auth-flow-local');
    expect(m?.state).toBe('paused');
    expect(m?.pausedReason).toContain('yolo_not_allowed');
    const ev = store.events.filter((e) => e.kind === 'state_changed' && e.actor === 'system');
    expect(ev).toHaveLength(1);
  });

  it('a still-valid charter revalidates without pausing', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: yolo, actor: OWNER });
    store.updateMission('auth-flow-local', { state: 'active' });
    expect((await service.revalidate('auth-flow-local')).ok).toBe(true);
    expect(store.getMission('auth-flow-local')?.state).toBe('active');
  });
});
