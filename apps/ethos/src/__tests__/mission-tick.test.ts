import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  createAgentLoop: vi.fn(),
  exists: vi.fn(async () => false),
  enabled: false,
}));

vi.mock('../wiring', () => ({
  createAgentLoop: h.createAgentLoop,
  getStorage: () => ({ exists: h.exists }),
}));
vi.mock('@ethosagent/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ethosagent/config')>()),
  ethosDir: () => '/tmp/ethos-mission-tick-test',
}));
vi.mock('@ethosagent/wiring', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ethosagent/wiring')>()),
  readMissionsConstitution: async () => ({ missions: { enabled: h.enabled } }),
}));

import type { EthosConfig } from '@ethosagent/config';
import type { MissionsRuntime } from '@ethosagent/wiring';
import { runMissionTickOnce, setMissionReportNotify, setMissionsHost } from '../lib/mission-tick';

const config = {} as EthosConfig;
const fakeRuntime = (report: Awaited<ReturnType<MissionsRuntime['tick']>>) =>
  ({
    tick: vi.fn(async () => report),
    setNotify: vi.fn(),
    setQuestionCardSender: vi.fn(),
  }) as unknown as MissionsRuntime & {
    tick: ReturnType<typeof vi.fn>;
    setNotify: ReturnType<typeof vi.fn>;
  };

beforeEach(() => {
  setMissionsHost(undefined);
  h.createAgentLoop.mockReset();
  h.exists.mockReset();
  h.exists.mockResolvedValue(false);
  h.enabled = false;
});

describe('mission-tick system task', () => {
  it('uses the host runtime and builds no second agent loop', async () => {
    const missions = fakeRuntime({ result: { enabled: true, onErrorFailures: 0, missions: [] } });
    setMissionsHost(missions);
    h.enabled = true;
    expect(await runMissionTickOnce(config)).toBe('Mission tick: 0 mission(s)');
    expect(missions.tick).toHaveBeenCalledTimes(1);
    expect(h.createAgentLoop).not.toHaveBeenCalled();
  });

  it('hands the gateway sender to the runtime before each tick (plan missions Task 1.8)', async () => {
    const missions = fakeRuntime({ result: { enabled: true, onErrorFailures: 0, missions: [] } });
    setMissionsHost(missions);
    h.enabled = true;
    const notify = vi.fn(async () => true as const);
    setMissionReportNotify(notify);
    await runMissionTickOnce(config);
    expect(missions.setNotify).toHaveBeenCalledWith(notify);
    setMissionReportNotify(undefined);
    await runMissionTickOnce(config);
    expect(missions.setNotify).toHaveBeenLastCalledWith(undefined);
  });

  it('with no host and missions off, builds no loop at all', async () => {
    expect(await runMissionTickOnce(config)).toBe('Missions are off; nothing to do');
    expect(h.createAgentLoop).not.toHaveBeenCalled();
  });

  it('with no host and missions on, builds one loop and reuses it', async () => {
    h.enabled = true;
    const missions = fakeRuntime({ skipped: 'disabled' });
    h.createAgentLoop.mockResolvedValue({ missions });
    await runMissionTickOnce(config);
    await runMissionTickOnce(config);
    expect(h.createAgentLoop).toHaveBeenCalledTimes(1);
    expect(missions.tick).toHaveBeenCalledTimes(2);
  });

  it('reports a locked tick with the holder text', async () => {
    setMissionsHost(
      fakeRuntime({
        skipped: 'locked',
        holderPid: 42,
        message: 'pid 42 holds missions.write.lock',
      }),
    );
    expect(await runMissionTickOnce(config)).toContain('pid 42');
  });
});
