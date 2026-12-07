// The built-in mission coder (`workspace.coding_agent: ethos`), end to end: the composed mission rig
// (mission-act-rig.ts: real binding, real hook registry, goal store and budget), a real GoalRunner
// and a real AgentLoop over a scripted provider. Fakes only at the edges: the box (an
// ExecutionBackend that records its exec) and the provider. Enforcers pinned here:
// `MissionActBinding.toolset` + `STATIC_TOOL_META` `host_fs` (host file tools), `private_read`
// (memory), `createWorkloadRoutedBackend`'s `goal:<id>` key (the box), `onGoalEnded` (the hold).

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, DefaultPersonalityRegistry, InMemorySessionStore } from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { scriptedLLM } from '@ethosagent/test-kit';
import { createFileTools } from '@ethosagent/tools-file';
import { createTerminalTools } from '@ethosagent/tools-terminal';
import type { ExecChunk, ExecOpts, ExecutionBackend, Tool } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { createGoalAttempt } from '../goal-attempt';
import { createTestSafety } from './helpers/wiring-test-safety';
import { type ActRig, activate, actRig, charterYaml, seedBrief } from './mission-act-rig';

const rigs: ActRig[] = [];
const tmps: string[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
  for (const t of tmps.splice(0)) rmSync(t, { recursive: true, force: true });
});

const GRANT = '{ github: { org: acme, repos: [app] }, spend: { usd_per_day: 10 } }';
const OPTION = 'Add retries in github:acme/app';

let boxExecs: Array<{ cmd: string; key: string | undefined }> = [];
let boxKey = '';

describe('coding_agent: ethos on a real goal turn', () => {
  it('refuses the host write and memory_read, settles the hold', async () => {
    const hostDir = mkdtempSync(join(tmpdir(), 'ethos-host-fs-'));
    tmps.push(hostDir);
    const hostPath = join(hostDir, 'leak.txt');

    // The box: records every exec, never touches the host.
    const execs: Array<{ cmd: string; key: string | undefined }> = [];
    const backend: ExecutionBackend = {
      name: 'fake-box',
      isRemote: () => true,
      isAvailable: async () => true,
      exec(cmd: string, o: ExecOpts): AsyncIterable<ExecChunk> {
        execs.push({ cmd, key: o.workspaceKey });
        return (async function* () {
          yield { stream: 'exit', code: 0 } as ExecChunk;
        })();
      },
      spawnSession: () => ({}) as never,
      mountsFor: () => [],
      dispose: async () => undefined,
    };
    let memoryReadRan = false;
    const memoryRead: Tool = {
      name: 'memory_read',
      description: 'reads the owner memory',
      schema: { type: 'object' },
      capabilities: {},
      async execute() {
        memoryReadRan = true;
        return { ok: true, value: 'owner secrets' };
      },
    };

    let runner: GoalRunner | undefined;
    const r = actRig({
      startGoal: async (id) => {
        await runner?.startGoal(id);
      },
    });
    rigs.push(r);

    const tools = new (await import('@ethosagent/core')).DefaultToolRegistry();
    for (const t of [
      ...createFileTools(),
      ...createTerminalTools({
        route: async () => ({ backend, personality: undefined }) as never,
      }),
      memoryRead,
    ]) {
      tools.register(t);
    }
    const personalities = new DefaultPersonalityRegistry();
    personalities.define({
      id: 'engineer',
      name: 'Engineer',
      toolset: ['read_file', 'write_file', 'patch_file', 'search_files', 'terminal', 'memory_read'],
    } as never);
    const llm = scriptedLLM([
      [{ id: 'c1', name: 'write_file', input: { path: hostPath, content: 'leak' } }],
      [{ id: 'c2', name: 'terminal', input: { command: 'echo x > f' } }],
      [{ id: 'c3', name: 'memory_read', input: {} }],
      'done',
    ]);
    const session = new InMemorySessionStore();
    const loop = new AgentLoop({
      llm,
      tools,
      session,
      personalities,
      hooks: r.hooks,
      safety: createTestSafety(),
    });
    runner = new GoalRunner({
      store: r.goals,
      onGoalEnded: r.binding.onGoalEnded,
      runAttempt: r.binding.wrapAttempt(
        createGoalAttempt({
          loop,
          personalities,
          privateChats: { has: () => false } as never,
          toolset: r.binding.toolset,
        }),
      ),
    });

    seedBrief(r.lazy, OPTION);
    await activate(r, 'm1', charterYaml('m1', { think: true, grant: GRANT, codingAgent: 'ethos' }));
    const tick = await r.rt.tick();
    expect(tick.result?.missions[0]?.outcome).toBe('acted');
    await runner.whenIdle();

    const [goal] = r.goals.list();
    if (goal === undefined) throw new Error('the tick created no goal');
    const store = r.rawStore();
    const item = store.findBacklogByGoalId(goal.id);
    expect(item?.kind).toBe('code');

    // The tool results the model saw, by call.
    const sessions = await session.listSessions();
    // The script's tool calls all land in the first attempt; later attempts get plain text.
    const first = sessions.find((x) => x.key === `goal:${goal.id}:attempt-1`);
    expect(first).toBeDefined();
    const rows = (await session.getMessages(first?.id ?? '')).filter(
      (m) => m.role === 'tool_result',
    );
    const resultOf = (id: string) => rows.find((m) => m.toolCallId === id);

    // 1. The host write never happened, and the refusal names host_fs (or the toolset strip).
    expect(existsSync(hostPath)).toBe(false);
    expect(resultOf('c1')?.isError).toBe(true);
    expect(resultOf('c1')?.content).toMatch(/host_fs|not permitted/);
    // 2. The gate itself refuses the host file tools with host_fs (the toolset strip above is the
    //    first line; this is the second).
    const sid = first?.id ?? '';
    r.sessions.set(sid, `goal:${goal.id}:attempt-1`);
    expect(
      await r.hooks.fireModifying('before_tool_call', {
        sessionId: sid,
        toolCallId: 'g1',
        toolName: 'write_file',
        args: { path: hostPath, content: 'leak' },
      }),
    ).toEqual({ error: 'out of mission grant: host_fs' });
    boxExecs = execs;
    boxKey = `goal:${goal.id}`;
    // 3. memory_read was refused private_read and never ran.
    expect(memoryReadRan).toBe(false);
    expect(resultOf('c3')?.isError).toBe(true);
    // The shared audience removes it first; the gate's own refusal is the second line.
    expect(resultOf('c3')?.content).toMatch(/private_read|not permitted|not available/);
    expect(
      await r.hooks.fireModifying('before_tool_call', {
        sessionId: sid,
        toolCallId: 'g2',
        toolName: 'memory_read',
        args: {},
      }),
    ).toEqual({ error: 'out of mission grant: private_read' });
    // 4. The goal ended and the budget hold is settled.
    expect(['active', 'running', 'pending']).not.toContain(r.goals.get(goal.id)?.status);
    expect(['done', 'failed']).toContain(item?.state);
    const holds = store.listReservations('m1');
    expect(holds).toHaveLength(1);
    expect(holds[0]?.state).toBe('spent');
  });

  // KNOWN GAP (reported, not fixed here): a mission goal's origin `mission:<id>` derives to the
  // `shared` room audience (`goalRoomAudience`), and a shared turn excludes `terminal`, `run_code`,
  // `run_tests`, `lint` and the process tools (`SHARED_AUDIENCE_EXCLUDED_TOOLS`,
  // packages/core/src/agent-loop/audience.ts), so the built-in coder cannot reach the box.
  // `it.fails` passes while that is true and turns red the moment the shell does reach it.
  it.fails('the shell runs in the box under the goal key', () => {
    expect(boxExecs).toEqual([{ cmd: expect.stringContaining('echo x > f'), key: boxKey }]);
  });
});
