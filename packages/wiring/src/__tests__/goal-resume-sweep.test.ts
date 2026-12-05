import type { Logger } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startGoalResumeSweep } from '../goal-resume-sweep';

const logger = (): Logger & { warns: string[]; infos: string[] } => {
  const warns: string[] = [];
  const infos: string[] = [];
  const l = {
    warns,
    infos,
    debug: () => {},
    info: (m: string) => void infos.push(m),
    warn: (m: string) => void warns.push(m),
    error: () => {},
    child: () => l,
  };
  return l;
};

describe('startGoalResumeSweep', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sweeps at start-up and on every interval, and logs what it started', async () => {
    const sweep = vi.fn(async () => ['g1']);
    const log = logger();
    const stop = startGoalResumeSweep({ sweep, logger: log, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sweep).toHaveBeenCalledTimes(3);
    expect(log.infos[0]).toContain('g1');
    stop();
  });

  it('skips a tick while the previous sweep runs', async () => {
    let release: () => void = () => {};
    const sweep = vi.fn(() => new Promise<string[]>((r) => (release = () => r([]))));
    const stop = startGoalResumeSweep({ sweep, logger: logger(), intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(sweep).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sweep).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps ticking after a failing sweep', async () => {
    const sweep = vi.fn().mockRejectedValueOnce(new Error('db busy')).mockResolvedValue([]);
    const log = logger();
    const stop = startGoalResumeSweep({ sweep, logger: log, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(log.warns[0]).toContain('db busy');
    expect(sweep).toHaveBeenCalledTimes(2);
    stop();
  });

  it('stop clears the timer', async () => {
    const sweep = vi.fn(async () => []);
    const stop = startGoalResumeSweep({ sweep, logger: logger(), intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(1);
  });
});
