// The built-in mission coder (`workspace.coding_agent: ethos`), end to end: the composed mission rig
// (mission-act-rig.ts: real binding, real hook registry, goal store and budget), a real GoalRunner
// and a real AgentLoop over a scripted provider. Fakes only at the edges: the box (an
// ExecutionBackend that records its exec) and the provider. Enforcers pinned here:
// `MissionActBinding.toolset` + `STATIC_TOOL_META` `host_fs` (host file tools), `private_read`
// (memory), `createWorkloadRoutedBackend`'s `goal:<id>` key (the box), `onGoalEnded` (the hold),
// and ADR 0015 (G-MSN-EXEC): the shell reaches the box only when `contained` holds
// (`MissionActBinding.attempt` -> `readmitContainedExec`, the gate's `exec_not_contained`).

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentLoop,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
  InMemorySessionStore,
} from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { scriptedLLM } from '@ethosagent/test-kit';
import { createFileTools } from '@ethosagent/tools-file';
import { createTerminalTools } from '@ethosagent/tools-terminal';
import type {
  ExecChunk,
  ExecOpts,
  ExecutionBackend,
  ExecutionPosture,
  SandboxWorkloadKind,
  Tool,
} from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { childContainedCtx } from '../compose-missions-act';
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

const IN_BOX = { backend: 'sandbox', sandboxProvider: 'e2b' } as ExecutionPosture;
// The guard still passes (backend sandbox, provider e2b) but the exec is not shown to run in the box.
const REFUSED_BOX = {
  backend: 'sandbox',
  sandboxProvider: 'e2b',
  sandboxRefused: { reason: 'credentials-missing' },
} as unknown as ExecutionPosture;

/** Runs one scripted mission goal turn (host write, shell, memory_read) and returns what it saw. */
async function drive(
  posture: ExecutionPosture,
  executionSandbox: { workloads?: SandboxWorkloadKind[] } = {},
) {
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
    posture,
    executionSandbox,
    startGoal: async (id) => {
      await runner?.startGoal(id);
    },
  });
  rigs.push(r);

  // Backends are required for a tool that declares capabilities; the shell needs none of them here
  // (it runs through `route`), so an empty set is enough.
  const tools = new DefaultToolRegistry({});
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

  // The tool results the model saw, by call. The script's calls all land in the first attempt;
  // later attempts get plain text.
  const sessions = await session.listSessions();
  const first = sessions.find((x) => x.key === `goal:${goal.id}:attempt-1`);
  expect(first).toBeDefined();
  const rows = (await session.getMessages(first?.id ?? '')).filter((m) => m.role === 'tool_result');
  const sid = first?.id ?? '';
  r.sessions.set(sid, `goal:${goal.id}:attempt-1`);
  const gate = (toolName: string, args: unknown) =>
    r.hooks.fireModifying('before_tool_call', {
      sessionId: sid,
      toolCallId: `g-${toolName}`,
      toolName,
      args,
      personalityId: 'engineer',
    });
  return {
    r,
    goal,
    item,
    store,
    execs,
    hostPath,
    gate,
    boxKey: `goal:${goal.id}`,
    memoryReadRan: () => memoryReadRan,
    resultOf: (id: string) => rows.find((m) => m.toolCallId === id),
  };
}

describe('coding_agent: ethos on a real goal turn', () => {
  it('refuses the host write and memory_read, runs the shell in the box, settles the hold', async () => {
    const t = await drive(IN_BOX);
    // 1. The host write never happened, and the refusal names host_fs (or the toolset strip).
    expect(existsSync(t.hostPath)).toBe(false);
    expect(t.resultOf('c1')?.isError).toBe(true);
    expect(t.resultOf('c1')?.content).toMatch(/host_fs|not permitted|not available/);
    // 2. The gate itself refuses the host file tools with host_fs (the toolset strip is the first line).
    expect(await t.gate('write_file', { path: t.hostPath, content: 'leak' })).toEqual({
      error: 'out of mission grant: host_fs',
    });
    // 3. ADR 0015: with contained true the shell is defined, executes, and lands in the box under
    //    the goal key (a readmitted terminal never reaches the host).
    expect(t.resultOf('c2')?.isError, String(t.resultOf('c2')?.content)).toBeFalsy();
    expect(t.execs).toEqual([{ cmd: expect.stringContaining('echo x > f'), key: t.boxKey }]);
    // 4. memory_read was refused private_read and never ran: the readmit is not a memory readmit.
    expect(t.memoryReadRan()).toBe(false);
    expect(t.resultOf('c3')?.isError).toBe(true);
    expect(t.resultOf('c3')?.content).toMatch(/private_read|not permitted|not available/);
    expect(await t.gate('memory_read', {})).toEqual({
      error: 'out of mission grant: private_read',
    });
    // 5. process_* stays refused even when contained: they read the HOST registry.
    expect(await t.gate('process_list', {})).toEqual({
      error: 'out of mission grant: host_process',
    });
    // 6. The goal ended and the budget hold is settled.
    expect(['active', 'running', 'pending']).not.toContain(t.r.goals.get(t.goal.id)?.status);
    expect(['done', 'failed']).toContain(t.item?.state);
    const holds = t.store.listReservations('m1');
    expect(holds).toHaveLength(1);
    expect(holds[0]?.state).toBe('spent');
  });

  // Security review L4: the tool derives its box key from `rootSessionKey` (`deriveWorkspaceKey`), so
  // the gate must judge a delegated child (`:sub:` key) by the same root, not as a `session:` workload.
  it('judges a :sub: child session of the goal by its root key, like the tool does', async () => {
    const NOT_CONTAINED = { error: 'out of mission grant: exec_not_contained' };
    const childCall = async (t: Awaited<ReturnType<typeof drive>>) => {
      t.r.sessions.set('child-sid', `goal:${t.goal.id}:attempt-1:sub:task::2`);
      return t.r.hooks.fireModifying('before_tool_call', {
        sessionId: 'child-sid',
        toolCallId: 'c-t',
        toolName: 'terminal',
        args: { command: 'echo x' },
        personalityId: 'engineer',
      });
    };
    // Goals run in the box: so does their child. Judged as a `session:` key it was "chat", not listed.
    expect(await childCall(await drive(IN_BOX, { workloads: ['goals'] }))).not.toEqual(
      NOT_CONTAINED,
    );
    // (A mission whose goals are not in the box never activates: `posture_local`.)
    expect(childContainedCtx('goal:g1:attempt-1:sub:task::2')).toEqual({
      rootSessionKey: 'goal:g1:attempt-1',
    });
    expect(childContainedCtx('goal:g1:attempt-1:job:x:ab12')).toMatchObject({ jobId: 'child' });
    expect(childContainedCtx('goal:g1:attempt-1')).toBeUndefined();
    // L1: a job nested under a sub is still a job, and its root is the prefix before the FIRST child segment.
    expect(childContainedCtx('goal:g1:p:sub:x:job:y')).toEqual({
      rootSessionKey: 'goal:g1:p',
      jobId: 'child',
    });
    expect(childContainedCtx('goal:g1:p:job:x:sub:y')).toEqual({
      rootSessionKey: 'goal:g1:p',
      jobId: 'child',
    });
  });

  it('with contained false the shell is not defined, the gate refuses exec_not_contained, the box gets no exec', async () => {
    const t = await drive(REFUSED_BOX);
    expect(t.resultOf('c2')?.isError).toBe(true);
    expect(t.execs).toEqual([]);
    expect(await t.gate('terminal', { command: 'echo x > f' })).toEqual({
      error: 'out of mission grant: exec_not_contained',
    });
    expect(existsSync(t.hostPath)).toBe(false);
    expect(t.memoryReadRan()).toBe(false);
  });
});
