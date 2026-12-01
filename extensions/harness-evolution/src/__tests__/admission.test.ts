import { describe, expect, it } from 'vitest';
import { type AdmissionInput, type AdmissionPeer, admit } from '../admission';

const m = (o: Record<string, number>): ReadonlyMap<string, number> => new Map(Object.entries(o));
const peer = (
  alpha: number,
  scores: Record<string, number>,
  cell: [number, number],
): AdmissionPeer => ({
  alpha,
  scores: m(scores),
  toolBucket: cell[0],
  promptBucket: cell[1],
});

function input(over: Partial<AdmissionInput>): AdmissionInput {
  return {
    childAlpha: 0.5,
    parentAlpha: 0.5,
    trainTasks: 4,
    childScores: m({ t1: 0.5, t2: 0.5, t3: 0.5, t4: 0.5 }),
    childCell: { toolBucket: 0, promptBucket: 0 },
    peers: [peer(0.5, { t1: 0.5, t2: 0.5, t3: 0.5, t4: 0.5 }, [0, 0])],
    openEnded: true,
    ...over,
  };
}

describe('admit (D10)', () => {
  it('better (delta rule): needs max(0.02, 1/|train|)', () => {
    expect(admit(input({ childAlpha: 0.75 }))).toBe('better'); // delta = 0.25
    expect(admit(input({ childAlpha: 0.7, openEnded: false }))).toBeNull();
    expect(admit(input({ childAlpha: 0.51, trainTasks: 100, openEnded: false }))).toBeNull();
    expect(admit(input({ childAlpha: 0.52, trainTasks: 100, openEnded: false }))).toBe('better');
  });

  it('pareto:2 when strictly best on two tasks', () => {
    const r = admit(
      input({
        childAlpha: 0.5,
        childScores: m({ t1: 1, t2: 1, t3: 0, t4: 0 }),
        peers: [peer(0.5, { t1: 0.5, t2: 0.5, t3: 0.5, t4: 0.5 }, [0, 0])],
      }),
    );
    expect(r).toBe('pareto:2');
  });

  it('a tie on a task is not novel', () => {
    expect(
      admit(input({ childScores: m({ t1: 0.5 }), peers: [peer(0.5, { t1: 0.5 }, [0, 0])] })),
    ).toBeNull();
  });

  it('new cell admitted though worse', () => {
    const r = admit(input({ childAlpha: 0.2, childCell: { toolBucket: 2, promptBucket: 1 } }));
    expect(r).toBe('cell:(2,1)');
  });

  it('cell elite replaced only when better', () => {
    expect(
      admit(input({ childAlpha: 0.5, childCell: { toolBucket: 0, promptBucket: 0 } })),
    ).toBeNull();
    expect(admit(input({ childAlpha: 0.45 }))).toBeNull();
    const r = admit(input({ childAlpha: 0.6, parentAlpha: 0.55, trainTasks: 4 }));
    expect(r).toBe('cell:(0,0)');
  });

  it('the v0 rule admits only on better', () => {
    expect(
      admit(
        input({ openEnded: false, childAlpha: 0.2, childCell: { toolBucket: 3, promptBucket: 3 } }),
      ),
    ).toBeNull();
  });
});
