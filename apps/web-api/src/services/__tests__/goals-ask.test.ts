import { describe, expect, it } from 'vitest';
import { type GoalAskResult, GoalsService } from '../goals.service';
import { InMemoryGoalStore, recordingExecutor } from './in-memory-goals';

// `goals.ask` resolves the goal's own backend (a team goal asks on its team's
// executor) exactly as `steer` does, and hands back the executor's result.

const sharedStore = new InMemoryGoalStore();
function pair() {
  return { store: sharedStore, executor: recordingExecutor({ canExecute: true }) };
}

describe('GoalsService.ask', () => {
  it('returns the executor result for a goal on the main pair', async () => {
    const main = pair();
    const asked: Array<[string, string]> = [];
    main.executor.ask = (id, text) => {
      asked.push([id, text]);
      return { ok: true, qid: 'q_1' };
    };
    const service = new GoalsService({ goals: main });
    const { goal } = await service.create({ personalityId: 'p', goalText: 'do it' });

    expect(await service.ask(goal.id, 'where?')).toEqual({ ok: true, qid: 'q_1' });
    expect(asked).toEqual([[goal.id, 'where?']]);
  });

  it('passes refusals through unchanged', async () => {
    const main = pair();
    const results: GoalAskResult[] = [
      { ok: false, reason: 'goal-not-running' },
      { ok: false, reason: 'question-pending', qid: 'q_9' },
    ];
    main.executor.ask = () => results.shift() ?? { ok: true, qid: 'x' };
    const service = new GoalsService({ goals: main });
    const { goal } = await service.create({ personalityId: 'p', goalText: 'do it' });

    expect(await service.ask(goal.id, 'a')).toEqual({ ok: false, reason: 'goal-not-running' });
    expect(await service.ask(goal.id, 'b')).toEqual({
      ok: false,
      reason: 'question-pending',
      qid: 'q_9',
    });
  });

  it('asks on the team pair that runs a team goal, and refuses with no backend', async () => {
    const main = pair();
    const team = pair();
    let teamAsks = 0;
    team.executor.ask = () => {
      teamAsks++;
      return { ok: true, qid: 'q_t' };
    };
    const service = new GoalsService({
      goals: main,
      goalsFor: async (personalityId) => (personalityId === 'marketer' ? team : undefined),
    });
    const { goal } = await service.create({ personalityId: 'marketer', goalText: 'post' });

    expect(await service.ask(goal.id, 'status?')).toEqual({ ok: true, qid: 'q_t' });
    expect(teamAsks).toBe(1);
    expect(await new GoalsService({}).ask('nope', 'hi')).toEqual({
      ok: false,
      reason: 'goal-not-running',
    });
  });
});
