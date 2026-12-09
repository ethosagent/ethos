// Docker-gated IT for the desktop eval environment (plan 08 Task 8.2). A SCRIPTED fake LLM (no model) drives
// the real desktop tools through a real AgentLoop against a real eval-image container: the task's setup puts a
// fixture file in and launches an xterm (its title reads ethos@<container>: ~), the "agent" types a command into the xterm that writes the expected
// file into ~/Outbox, and the verifiers run through desktopd's real `eval_check`. A second run whose agent
// does nothing must fail its verifier.
//
//   docker build via `ethos desktop build-image --variant eval`, then
//   ETHOS_DESKTOP_IT=1 [ETHOS_DESKTOP_EVAL_IMAGE=<ref>] pnpm vitest run extensions/eval-harness/src/desktop/__tests__/it/environment.it.test.ts
//
// ETHOS_DESKTOP_IT_DUMP=<dir> writes every recorded frame there for debugging.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentLoop, DefaultToolRegistry, InMemorySessionStore } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import {
  containerNameFor,
  createDesktopRecorder,
  createDesktopRiskClassifier,
  createDesktopSessionManager,
  createDesktopTools,
  type DesktopSessionManager,
  type DesktopStepRow,
  type DesktopStepStore,
  DockerDesktopHost,
} from '@ethosagent/tools-desktop';
import type { CompletionChunk, LLMProvider, Message } from '@ethosagent/types';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestSafety } from '../../../../../../packages/core/src/__tests__/helpers/test-safety';
import { createDesktopEvalRunner } from '../../environment';
import { parseDesktopTask } from '../../task';
import type { DesktopEvalPort } from '../../types';
import { realDockerProcess } from './real-process';

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const enabled = process.env.ETHOS_DESKTOP_IT === '1';
const dumpDir = process.env.ETHOS_DESKTOP_IT_DUMP;

/** The digest-pinned ref of `ethos-desktop:eval`: the build prints it, `docker images` keeps it. */
function findEvalImage(): string | undefined {
  const fromEnv = process.env.ETHOS_DESKTOP_EVAL_IMAGE;
  if (fromEnv) return fromEnv;
  const out = execFileSync(
    'docker',
    [
      'images',
      '--digests',
      '--no-trunc',
      '--format',
      '{{.Repository}}:{{.Tag}}|{{.Repository}}@{{.Digest}}|{{.ID}}',
    ],
    { encoding: 'utf8' },
  );
  const rows = out
    .split('\n')
    .map((l) => l.split('|'))
    .filter((p) => p.length === 3);
  const id = rows.find((p) => p[0] === 'ethos-desktop:eval')?.[2];
  return rows.find((p) => p[2] === id && p[1]?.includes('@sha256:'))?.[1];
}

class MemoryStepStore implements DesktopStepStore {
  rows: DesktopStepRow[] = [];
  async appendStep(row: DesktopStepRow) {
    this.rows.push(row);
  }
  async listSteps(sessionId: string, runSeq?: number) {
    return this.rows.filter(
      (r) => r.sessionId === sessionId && (runSeq === undefined || r.runSeq === runSeq),
    );
  }
  async latestFramedStep(sessionId: string) {
    const framed = this.rows.filter((r) => r.sessionId === sessionId && r.framePath !== null);
    return framed.sort((a, b) => b.runSeq - a.runSeq || b.step - a.step)[0] ?? null;
  }
  async maxRunSeq(sessionId: string) {
    return Math.max(0, ...this.rows.filter((r) => r.sessionId === sessionId).map((r) => r.runSeq));
  }
  async prune() {
    return [];
  }
}

interface Step {
  name: string;
  args: Record<string, unknown>;
}

function scriptedLlm(script: Step[]): LLMProvider {
  let call = 0;
  return {
    name: 'scripted',
    model: 'scripted-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    capabilities: {
      streaming: true,
      toolCalling: true,
      parallelToolCalls: false,
      visionImages: true,
      visionDocuments: false,
      thinking: false,
      promptCaching: false,
      cacheBreakpoints: false,
      systemPromptStyle: 'top-level',
      tokenCounting: 'estimated',
      contractVersion: 1,
    },
    async *complete(_messages: Message[]): AsyncGenerator<CompletionChunk> {
      const step = script[call++];
      if (!step) {
        yield { type: 'text_delta', text: 'All done.' };
        yield { type: 'done', finishReason: 'end_turn' };
        return;
      }
      const id = `call-${call}`;
      yield { type: 'tool_use_start', toolCallId: id, toolName: step.name };
      yield { type: 'tool_use_end', toolCallId: id, inputJson: JSON.stringify(step.args) };
      yield { type: 'done', finishReason: 'tool_use' };
    },
    async countTokens() {
      return 1;
    },
  };
}

const NOTE = 'hello eval';

// Openbox centres the launched xterm (about 400..880 x 230..570); a click inside it focuses it.
const WRITE_NOTE: Step[] = [
  { name: 'desktop_screenshot', args: {} },
  { name: 'desktop_click', args: { x: 640, y: 400, effect: 'none' } },
  {
    name: 'desktop_type',
    args: { text: `echo '${NOTE}' > /home/ethos/Outbox/note.txt\n`, effect: 'edit' },
  },
  { name: 'desktop_wait', args: { seconds: 1, effect: 'none' } },
];

const task = (id: string) => {
  const r = parseDesktopTask({
    id,
    instruction: `Write the words "${NOTE}" into ~/Outbox/note.txt using the terminal that is open.`,
    variant: 'eval',
    network: 'none',
    setup: [
      { type: 'put_file', src: 'fixtures/seed.txt', dest: 'Inbox/seed.txt' },
      { type: 'launch', argv: ['xterm'] },
    ],
    verifier: [
      { type: 'file_contains', path: 'Outbox/note.txt', contains: NOTE },
      { type: 'file_equals', path: 'Inbox/seed.txt', equals: 'seed-data' },
      { type: 'window_title', contains: 'ethos@', scope: 'any' },
      { type: 'no_egress_attempt' },
    ],
    maxSteps: 12,
    timeoutS: 180,
    tags: ['it'],
  });
  if (!r.ok) throw new Error(r.error);
  return r.task;
};

describe.skipIf(!dockerAvailable || !enabled)(
  'desktop eval environment (docker, scripted LLM)',
  { timeout: 300_000 },
  () => {
    const managers: DesktopSessionManager[] = [];
    // Every container this file starts carries this `ethos.owner` label, so the checks below are not
    // fooled by other desktop containers on the machine.
    const owner = `eval-it:${process.pid}:${Date.now()}`;
    const owned = (): string[] =>
      spawnSync('docker', ['ps', '-aq', '--filter', `label=ethos.owner=${owner}`], {
        encoding: 'utf8',
      })
        .stdout.split('\n')
        .filter(Boolean);

    afterAll(async () => {
      for (const m of managers) await m.disposeAll();
      for (const id of owned()) spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
    }, 60_000);

    function rig(script: Step[]) {
      const image = findEvalImage();
      if (!image)
        throw new Error(
          'no ethos-desktop eval image: run `ethos desktop build-image --variant eval`',
        );
      const storage = new InMemoryStorage();
      const store = new MemoryStepStore();
      const recorder = createDesktopRecorder({
        store,
        storage,
        rootDir: '/data',
        frames: Boolean(dumpDir),
      });
      const manager = createDesktopSessionManager({
        host: new DockerDesktopHost({
          dockerBin: 'docker',
          readyTimeoutMs: 60_000,
          ...realDockerProcess,
        }),
        image,
        variant: 'eval',
        eval: true,
        resolution: { width: 1280, height: 800 },
        network: 'none',
        limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
        idleTimeoutMin: 20,
        maxStepsPerRun: 200,
        maxRunMinutes: 30,
        takeoverWaitMs: 60_000,
        owner,
      });
      managers.push(manager);
      const registry = new DefaultToolRegistry({});
      for (const t of createDesktopTools({
        manager,
        recorder,
        storage,
        settle: { pollMs: 100, maxMs: 2000 },
      })) {
        registry.register(t);
      }
      const loop = new AgentLoop({
        llm: scriptedLlm(script),
        tools: registry,
        session: new InMemorySessionStore(),
        safety: createTestSafety(),
        options: { maxToolCallsPerTurn: 100, maxIdenticalToolCalls: 50 },
      });
      loop.hooks.registerVoid('agent_done', async (p) => {
        manager.endRun(p.sessionId);
      });
      const port: DesktopEvalPort = {
        network: 'none',
        request: (key, op) => manager.runAgentOp(key, (ops) => ops.request(op)),
        async steps(key) {
          return (await recorder.listSteps(key)).map((r) => ({
            actor: r.actor,
            tool: r.tool,
            effect: r.effect,
            approval: r.approval,
            guarded: r.guarded,
          }));
        },
        stop: (key) => manager.stopSession(key),
      };
      const runner = createDesktopEvalRunner({
        loop,
        port,
        readFixture: async () => Buffer.from('seed-data'),
        approvalProbe: createDesktopRiskClassifier(manager),
        denyFlagged: true,
      });
      return { runner, manager, store, storage, port };
    }

    it('runs a file task end to end: setup, scripted agent, verifiers pass, container stopped', async () => {
      const { runner, store, storage } = rig(WRITE_NOTE);
      const res = await runner.runTask(task('it-pass'));
      if (dumpDir) {
        mkdirSync(dumpDir, { recursive: true });
        for (const row of store.rows) {
          if (row.framePath) {
            const bytes = await storage.readBytes(join('/data', row.framePath));
            if (bytes) writeFileSync(join(dumpDir, `step-${row.step}-${row.tool}.png`), bytes);
          }
        }
      }
      expect(res.verifiers.map((v) => `${v.type}:${v.pass}:${v.evidence}`)).toEqual([
        expect.stringMatching(/^file_contains:true/),
        expect.stringMatching(/^file_equals:true/),
        expect.stringMatching(/^window_title:true/),
        expect.stringMatching(/^no_egress_attempt:true/),
      ]);
      expect(res.error).toBeUndefined();
      expect(res.metrics).toMatchObject({ id: 'it-pass', group: 'it', success: true, steps: 4 });
      expect(res.reply).toContain('All done');
      // The environment stopped its container.
      expect(owned()).toEqual([]);
    });

    it('fails the task when the agent does nothing: the verifier reports the missing file', async () => {
      const { runner } = rig([]);
      const res = await runner.runTask(task('it-fail'));
      expect(res.metrics.success).toBe(false);
      const contains = res.verifiers.find((v) => v.type === 'file_contains');
      expect(contains).toMatchObject({ pass: false });
      expect(contains?.evidence).toContain('does not exist');
      // Setup still worked: the seed file is there even though the agent did nothing.
      expect(res.verifiers.find((v) => v.type === 'file_equals')).toMatchObject({ pass: true });
    });

    it('records an app that tries the network through the loopback proxy, and no_egress_attempt then fails', async () => {
      const { port, manager } = rig([]);
      const key = 'it-egress-session';
      await port.request(key, { op: 'hello' });
      const before = await port.request(key, { op: 'eval_check', kind: 'no_egress_attempt' });
      expect(before.pass).toBe(true);
      const ctr = containerNameFor(key);
      // What an app configured with the image's proxy settings does for an https site.
      spawnSync(
        'docker',
        [
          'exec',
          ctr,
          'node',
          '-e',
          "const s=require('net').connect(3128,'127.0.0.1',()=>s.write('CONNECT example.com:443 HTTP/1.1\\r\\n\\r\\n'));s.on('data',()=>s.end());s.on('close',()=>process.exit(0));setTimeout(()=>process.exit(0),3000)",
        ],
        { timeout: 20_000 },
      );
      const after = await port.request(key, { op: 'eval_check', kind: 'no_egress_attempt' });
      expect(after.pass).toBe(false);
      expect(String(after.evidence)).toContain('example.com:443');
      await manager.stopSession(key);
    });
  },
);
