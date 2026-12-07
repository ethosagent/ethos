import { FsStorage } from '@ethosagent/storage-fs';
import { MissionsListOutputSchema } from '@ethosagent/web-contracts';
import { createStandaloneMissions, missionStatusOf, renderMissionStatus } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { handleMissionsRpc } from '../../../acp-server/src/missions';
import { createMissionsClientPort } from '../../../mcp-server/src/missions-port';
import { callMissionTool } from '../../../mcp-server/src/tools/missions';
import { SAME, useMissionsRpc } from './routes/missions-rpc-fixtures';

// plan missions Task 5.5, surface table (plan/phases/missions.md "How the user uses it"): each P5
// row owned by this file shows the `renderMissionStatus` sentence as it is. The rows for desktop,
// TUI, VS Code and voice are in missions-surface-matrix-clients.test.ts.
//
// Enforcer of "the sentence is the renderer's": `expectedSentence` calls `renderMissionStatus`
// (extensions/mission-runner/src/tell/status.ts) itself for mission m1, and each row's text must
// equal it. MCP and ACP get `statusOf` injected, so the spy proves they went through it.

const ROWS = ['MCP server', 'ACP server', 'Mobile remote (web-api bearer key)'] as const;

describe('missions surface matrix (MCP, ACP, mobile remote)', () => {
  const h = useMissionsRpc();

  async function withRuntime<T>(
    fn: (runtime: ReturnType<typeof createStandaloneMissions>['missions']) => Promise<T>,
  ): Promise<T> {
    await h.seedMission();
    const standalone = createStandaloneMissions({
      storage: new FsStorage(),
      dataDir: h.dataDir,
      personalities: h.personalities(),
      probes: { personalityExists: async () => true, llmKeyPresent: async () => true },
    });
    try {
      return await fn(standalone.missions);
    } finally {
      await standalone.dispose();
    }
  }

  /** What `renderMissionStatus` says for the seeded mission m1 (owner PM, active, level 0). */
  const expectedSentence = () =>
    withRuntime(async (runtime) => {
      const { view } = await runtime.open();
      const mission = view.getMission('m1');
      if (mission === null) throw new Error('seed missing');
      return renderMissionStatus({
        mission,
        personality: { name: 'PM' },
        missionsEnabled: true,
      }).sentence;
    });

  const withPort = <T>(
    statusOf: typeof missionStatusOf,
    fn: (port: ReturnType<typeof createMissionsClientPort>) => Promise<T>,
  ) =>
    withRuntime((runtime) =>
      fn(
        createMissionsClientPort({
          runtime,
          personalities: h.personalities(),
          enabled: async () => true,
          statusOf,
          actor: 'cli',
        }),
      ),
    );

  const escaped = (s: string) => JSON.stringify(s).slice(1, -1);

  it('lists the rows this file covers', () => {
    expect(ROWS).toHaveLength(3);
  });

  it('MCP: mission_read shows the renderMissionStatus sentence', async () => {
    const statusOf = vi.fn(missionStatusOf);
    const out = await withPort(statusOf, (port) => callMissionTool(port, 'mission_read', {}));
    expect(statusOf).toHaveBeenCalled();
    expect(out.isError).toBeUndefined();
    expect(out.content[0]?.text).toContain(escaped(await expectedSentence()));
  });

  it('ACP: missions/list shows the renderMissionStatus sentence', async () => {
    const statusOf = vi.fn(missionStatusOf);
    const out = await withPort(statusOf, (port) => handleMissionsRpc(port, 'missions/list', {}));
    expect(statusOf).toHaveBeenCalled();
    expect(JSON.stringify(out)).toContain(escaped(await expectedSentence()));
  });

  it('mobile remote: a missions:read key gets the renderMissionStatus sentence from missions.list', async () => {
    const expected = await expectedSentence();
    await h.boot();
    const { secret } = await h.apiKeys.create({ name: 'phone', scopes: ['missions:read'] });
    const res = await h.call('missions/list', {}, { authorization: `Bearer ${secret}`, ...SAME });
    expect(res.status).toBe(200);
    const list = await h.bodyAs(res, MissionsListOutputSchema);
    expect(list.missions[0]?.status.sentence).toBe(expected);
  });
});
