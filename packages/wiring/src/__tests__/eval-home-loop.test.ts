// D5 / D8.2 — an eval attempt owns its home: snapshot, fixture, seed memory,
// sessions.db, and markdown memory. Driven through the real composition root
// (`createEvalLoop` → `createAgentLoop`) with the operator's tree beside it.

import { join } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { AgentEvent, ExecutionBackendConfig, Logger } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createEvalLoop, prepareEvalHome, snapshotPersonality } from '../eval-suite';
import { createAgentLoop } from '../index';
import {
  assemblyDurations,
  fixtureAfterAll,
  fixtureBeforeAll,
  loadTask,
  operatorConfig,
  operatorDataDir,
  operatorStorage,
  outerHome,
  PERSONALITY,
  sessionRowCount,
  TASK_IMAGE,
  vaultOperatorConfig,
} from './eval-home-fixtures';

vi.mock('@ethosagent/execution-docker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/execution-docker')>();
  class RecordingDockerBackend extends actual.DockerExecutionBackend {
    readonly constructedWith: ExecutionBackendConfig;
    constructor(ctx: ConstructorParameters<typeof actual.DockerExecutionBackend>[0]) {
      super(ctx);
      this.constructedWith = ctx.config;
    }
  }
  return { ...actual, DockerExecutionBackend: RecordingDockerBackend };
});

beforeAll(fixtureBeforeAll);
afterAll(fixtureAfterAll);

describe('createEvalLoop', () => {
  async function openHome() {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-loop');
    return prepareEvalHome(
      operatorStorage,
      runDir,
      `attempt-${Date.now()}`,
      snap,
      join(outerHome, 'fixture'),
      [],
    );
  }

  const loopOpts = { disableDocker: true as const };

  it('writes sessions into the home and leaves the operator sessions.db unchanged', async () => {
    const home = await openHome();
    const operatorDb = join(operatorDataDir, 'sessions.db');
    const operatorRuntime = await createAgentLoop(operatorConfig(), {
      dataDir: operatorDataDir,
      workingDir: join(outerHome, 'operator'),
      disableDocker: true,
      profile: 'cli',
    });
    try {
      for await (const _ of operatorRuntime.loop.run('prime operator sessions', {
        sessionKey: 'cli:operator-prime',
        personalityId: PERSONALITY,
      })) {
        // drain
      }
    } finally {
      await operatorRuntime.dispose();
    }
    const countBeforeEval = sessionRowCount(operatorDb);
    expect(countBeforeEval).toBeGreaterThan(0);

    const runtime = await createEvalLoop(operatorConfig(), home, loadTask(), loopOpts);
    try {
      const events: AgentEvent[] = [];
      for await (const ev of runtime.loop.run('hello', {
        sessionKey: 'eval:tool-calling/eval-home:0',
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(sessionRowCount(join(home.root, 'sessions.db'))).toBeGreaterThan(0);
      expect(sessionRowCount(operatorDb)).toBe(countBeforeEval);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('routes memory_write into the eval home only', async () => {
    const home = await openHome();
    const operatorMemory = join(operatorDataDir, 'personalities', PERSONALITY, 'MEMORY.md');
    const beforeOperator = await operatorStorage.read(operatorMemory);

    const runtime = await createEvalLoop(operatorConfig(), home, loadTask(), loopOpts);
    try {
      for await (const _ of runtime.loop.run('remember', {
        sessionKey: 'eval:tool-calling/eval-home:1',
        personalityId: PERSONALITY,
        roomAudience: 'private',
      })) {
        // drain
      }
      const homeMemory = await operatorStorage.read(
        join(home.root, 'personalities', PERSONALITY, 'MEMORY.md'),
      );
      expect(homeMemory).toContain('EVAL-ONLY-MEMORY-BYTES');
      expect(await operatorStorage.read(operatorMemory)).toBe(beforeOperator);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('dispose removes the home tree', async () => {
    const home = await openHome();
    const root = home.root;
    expect(await operatorStorage.exists(root)).toBe(true);
    await home.dispose();
    expect(await operatorStorage.exists(root)).toBe(false);
  });

  it('passes the task docker image into the loop', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const home = await prepareEvalHome(
      operatorStorage,
      join(operatorDataDir, 'evals', 'homes', 'run-docker'),
      `attempt-${Date.now()}`,
      snap,
      join(outerHome, 'fixture'),
      [],
    );
    const runtime = await createEvalLoop(operatorConfig(), home, loadTask());
    try {
      const backend = runtime.executionBackends.get('docker');
      const constructed =
        backend !== undefined && 'constructedWith' in backend
          ? (backend as { constructedWith?: ExecutionBackendConfig }).constructedWith
          : undefined;
      expect(constructed?.images).toEqual({ default: TASK_IMAGE });
      // D10 ceiling: 3 × the task's env.cpu (1) and env.memoryMb (512).
      expect(constructed?.cpu).toBe(3);
      expect(constructed?.memoryMb).toBe(1536);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });

  it('sets disablePostTurnLearning', async () => {
    const spy = vi.spyOn(DefaultHookRegistry.prototype, 'registerVoid');
    const home = await openHome();
    try {
      const runtime = await createEvalLoop(
        { ...operatorConfig(), memoryCapture: { enabled: true } },
        home,
        loadTask(),
        loopOpts,
      );
      try {
        const agentDone = spy.mock.calls.filter(([name]) => name === 'agent_done').length;
        expect(agentDone).toBe(0);
        expect(runtime.onMemoryCaptured).toBeUndefined();
      } finally {
        await runtime.dispose();
      }
    } finally {
      spy.mockRestore();
      await home.dispose();
    }
  });

  it('forces markdown when the operator uses vault and records it on the home', async () => {
    const home = await openHome();
    const logLines: string[] = [];
    const logger: Logger = {
      info: (line: string) => {
        logLines.push(line);
        if (line.startsWith('createEvalLoop: assembly')) assemblyDurations.push(line);
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
      child: () => logger as Logger,
    };
    home.logger = logger;
    const runtime = await createEvalLoop(vaultOperatorConfig(), home, loadTask(), loopOpts);
    try {
      expect(home.memoryFingerprint).toBe('memory:markdown(forced-from-vault)');
      expect(runtime.memoryBundle.backend).toBe('markdown');
      expect(logLines.some((l) => l.startsWith('createEvalLoop: assembly'))).toBe(true);
    } finally {
      await runtime.dispose();
      await home.dispose();
    }
  });
});
