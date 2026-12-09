// A mission-owned turn never loads project context from the host process's cwd.
//
// `ethos serve` can be started inside any repo. The file-context injector renders AGENTS.md /
// CLAUDE.md from the turn's working directory (that cwd), so a mission's think turn wrote briefs
// about the HOST repo. Enforcers: `createMissionThinkTurn` / `createMissionReportTurn` /
// `createMissionWakeTurn` / `createGoalAttempt` / `createGoalPlan` pass `skipProjectContext`, and
// `assembleContext` (packages/core/src/agent-loop/stages/context-assembly.ts) skips the
// `file-context` injector for it. This test drives the REAL loop and the REAL injector.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentLoop, DefaultPersonalityRegistry, privateChatSetFrom } from '@ethosagent/core';
import { createInjectors } from '@ethosagent/skills';
import { FsStorage } from '@ethosagent/storage-fs';
import type { CompletionChunk, CompletionOptions, LLMProvider, Message } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestSafety } from '../../../core/src/__tests__/helpers/test-safety';
import { createGoalAttempt, createGoalPlan } from '../goal-attempt';
import { createMissionReportTurn } from '../mission-report-turn';
import { createMissionThinkTurn } from '../mission-think-turn';
import { createMissionWakeTurn } from '../mission-wake-turn';

const MARKER = 'HOST-SECRET-MARKER';

let hostCwd = '';
beforeAll(() => {
  hostCwd = mkdtempSync(join(tmpdir(), 'host-cwd-'));
  writeFileSync(join(hostCwd, 'AGENTS.md'), `# Host repo\n\n${MARKER}\n`);
});
afterAll(() => rmSync(hostCwd, { recursive: true, force: true }));

function rig() {
  const systems: string[] = [];
  const llm: LLMProvider = {
    name: 'capture',
    model: 'mock-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    async *complete(
      _m: Message[],
      _t: unknown,
      o: CompletionOptions,
    ): AsyncIterable<CompletionChunk> {
      systems.push(o.system ?? '');
      yield { type: 'text_delta', text: '```json\n{"items":[]}\n```' };
      yield { type: 'done', finishReason: 'end_turn' };
    },
    async countTokens() {
      return 1;
    },
  };
  const personalities = new DefaultPersonalityRegistry();
  vi.spyOn(personalities, 'getDefault').mockReturnValue({
    id: 'engineer',
    name: 'Engineer',
    toolset: [],
  });
  const { injectors } = createInjectors(personalities, { storage: new FsStorage() });
  const loop = new AgentLoop({
    llm,
    personalities,
    safety: createTestSafety(),
    injectors,
    options: { workingDir: hostCwd },
  });
  return { loop, systems, personalities };
}

const drain = async (it: AsyncIterable<unknown>) => {
  for await (const _ of it) {
    // drain
  }
};

describe('mission turns load no host project context', () => {
  it('control: a plain turn with the host cwd DOES render the host AGENTS.md', async () => {
    const { loop, systems } = rig();
    await drain(loop.run('hi', { sessionKey: 'cli:control', personalityId: 'engineer' }));
    expect(systems.join('\n')).toContain(MARKER);
  });

  it('a think turn', async () => {
    const { loop, systems } = rig();
    const turn = createMissionThinkTurn({
      loop,
      registeredTools: () => [],
      budget: {
        reserve: async () => ({ ok: true, reservation: { id: 'h' } }) as never,
        settle: () => null,
        release: () => null,
      },
      store: { listReservations: () => [] },
    });
    await turn({
      missionId: 'm1',
      personalityId: 'engineer',
      kind: 'plan',
      versionId: 'v0',
      text: 'plan it',
    });
    expect(systems).toHaveLength(1);
    expect(systems[0]).not.toContain(MARKER);
  });

  it('a report turn and a wake turn', async () => {
    const { loop, systems } = rig();
    const abortSignal = new AbortController().signal;
    const report = createMissionReportTurn({ loop, registeredTools: () => [] });
    await drain(
      report.runTurn({
        personalityId: 'engineer',
        sessionKey: 'mission:m1:report:r1:a1',
        abortSignal,
        text: 'facts',
        roomAudience: 'private',
      }),
    );
    const wake = createMissionWakeTurn({ loop });
    await drain(
      wake.runTurn({
        personalityId: 'engineer',
        sessionKey: 'mission:m1:wake:w1',
        abortSignal,
        text: 'woken',
        roomAudience: 'private',
      }),
    );
    expect(systems).toHaveLength(2);
    for (const s of systems) expect(s).not.toContain(MARKER);
  });

  it('a mission goal attempt and plan turn, but not a web goal turn', async () => {
    const { loop, systems, personalities } = rig();
    const privateChats = privateChatSetFrom({});
    const abortSignal = new AbortController().signal;
    const attempt = createGoalAttempt({
      loop,
      personalities,
      privateChats,
      toolset: (_o, base) => base,
    });
    const plan = createGoalPlan({ loop, personalities, privateChats, planToolset: () => [] });
    await drain(attempt('goal:g1:attempt-1', 'go', { origin: 'mission:m1', abortSignal }));
    await drain(plan('goal:g1:plan', 'plan', { origin: 'mission:m1', abortSignal } as never));
    expect(systems).toHaveLength(2);
    for (const s of systems) expect(s).not.toContain(MARKER);
    await drain(attempt('goal:g2:attempt-1', 'go', { origin: 'web', abortSignal }));
    expect(systems[2]).toContain(MARKER);
  });
});
