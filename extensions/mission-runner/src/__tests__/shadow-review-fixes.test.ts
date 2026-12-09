import { describe, expect, it } from 'vitest';
import { l0Yaml, runnerSetup } from './runner-fixtures';

const of = (s: ReturnType<typeof runnerSetup>, kind: string, refId?: string) =>
  s.store.events.filter((e) => e.kind === kind && (refId === undefined || e.refId === refId));

describe('shadow events use real kinds and dedupe on kind + refId', () => {
  it('writes would_build and would_ship, ref the backlog item, and never fyi', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'first');
    await s.runner.tick();
    const build = of(s, 'would_build', 'i1');
    const ship = of(s, 'would_ship', 'i1');
    expect(build).toHaveLength(1);
    expect(ship).toHaveLength(1);
    expect(ship[0]?.parentId).toBe(build[0]?.id);
    expect(build[0]?.refStore).toBe('missions');
    expect(s.store.events.filter((e) => e.kind === 'fyi')).toHaveLength(0);
  });

  it('a 70 KB title (payload becomes a stub) is still recorded once after 3 ticks', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'x'.repeat(70 * 1024));
    await s.runner.tick();
    await s.runner.tick();
    await s.runner.tick();
    expect(of(s, 'would_build', 'i1')).toHaveLength(1);
    expect(of(s, 'would_ship', 'i1')).toHaveLength(1);
  });

  it('an item id shaped like a secret is recorded once after 3 ticks', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    const id = `ghp_${'a'.repeat(36)}`;
    s.addAdopted('m1', id, 't');
    await s.runner.tick();
    await s.runner.tick();
    await s.runner.tick();
    expect(of(s, 'would_build', id)).toHaveLength(1);
    expect(of(s, 'would_ship', id)).toHaveLength(1);
  });

  it('a crash between would_build and would_ship writes the ship on the next tick', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 't');
    const real = s.audit.append.bind(s.audit);
    let crashed = false;
    s.audit.append = (i) => {
      if (i.kind === 'would_ship' && !crashed) {
        crashed = true;
        throw new Error('crash');
      }
      return real(i);
    };
    const first = await s.runner.tick();
    expect(first.missions[0]?.outcome).toBe('error');
    expect(of(s, 'would_build')).toHaveLength(1);
    expect(of(s, 'would_ship')).toHaveLength(0);
    await s.runner.tick();
    await s.runner.tick();
    expect(of(s, 'would_build')).toHaveLength(1);
    expect(of(s, 'would_ship')).toHaveLength(1);
  });

  it('does not scan the timeline: the shadow path never calls listEvents', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 't');
    s.store.listEvents = () => {
      throw new Error('full timeline scan');
    };
    const r = await s.runner.tick();
    expect(r.missions[0]?.outcome).toBe('shadow');
    expect(s.errors).toHaveLength(0);
  });
});
