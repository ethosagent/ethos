import { describe, expect, it } from 'vitest';
import { l0Yaml, runnerSetup } from './runner-fixtures';

const payloads = (s: ReturnType<typeof runnerSetup>, would: string) =>
  s.store.events
    .filter((e) => e.kind === 'fyi')
    .map((e) => ({ e, p: JSON.parse(e.payloadJson) as Record<string, unknown> }))
    .filter(({ p }) => p.would === would);

describe('shadow mode (L0)', () => {
  it('L0 never calls MissionGoalPort.create', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'idea');
    await s.runner.tick();
    expect(s.goalCalls).toHaveLength(0);
    expect(s.store.backlog[0]?.state).toBe('adopted');
  });

  it('L0 writes a would_build event per adopted item with its estimated cost', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'first');
    s.addAdopted('m1', 'i2', 'second');
    s.addAdopted('m1', 'i3', 'proposed only').state = 'proposed';
    await s.runner.tick();
    const builds = payloads(s, 'build');
    expect(builds.map(({ p }) => p.item_id).sort()).toEqual(['i1', 'i2']);
    for (const { e, p } of builds) {
      expect(p.estimated_usd).toBe(1.5);
      expect(e.actor).toBe('system');
      expect(e.refStore).toBe('missions');
    }
    expect(
      payloads(s, 'ship')
        .map(({ p }) => p.item_id)
        .sort(),
    ).toEqual(['i1', 'i2']);
  });

  it('writes each would_build once, however many ticks run', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'first');
    await s.runner.tick();
    await s.runner.tick();
    expect(payloads(s, 'build')).toHaveLength(1);
    s.addAdopted('m1', 'i2', 'second');
    await s.runner.tick();
    expect(payloads(s, 'build')).toHaveLength(2);
  });

  it('links the would_build event under the item decision event when it has one', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    const d = s.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'web:admin',
      payload: {},
    });
    const item = s.addAdopted('m1', 'i1', 'first');
    item.decisionEventId = d.id;
    await s.runner.tick();
    expect(payloads(s, 'build')[0]?.e.parentId).toBe(d.id);
  });
});
