// Docker-gated loop IT (plan 08 Task 3.5). A scripted fake LLM drives the real desktop tools through a
// real AgentLoop against a real container: open mousepad from the Openbox root menu and an xterm, type
// text, save into ~/Outbox through the GTK file dialog, and read the file back with desktop_get_file.
//
//   ETHOS_DESKTOP_IT=1 ETHOS_DESKTOP_IMAGE=<ref> pnpm vitest run extensions/tools-desktop/src/__tests__/it/loop.it.test.ts
//
// No tool launches an application, so the script starts mousepad the way an agent would: right-click the
// empty desktop (the Openbox root menu offers "Terminal emulator"), type `mousepad &` into the xterm.
// ETHOS_DESKTOP_IT_DUMP=<dir> writes every returned frame there for debugging.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentLoop, DefaultToolRegistry, InMemorySessionStore } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { AgentEvent, CompletionChunk, LLMProvider, Message } from '@ethosagent/types';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestSafety } from '../../../../../packages/core/src/__tests__/helpers/test-safety';
import { containerNameFor, DockerDesktopHost } from '../../host/docker-host';
import { createDesktopSessionManager, type DesktopSessionManager } from '../../manager';
import { createDesktopRecorder } from '../../recorder';
import { createDesktopTools } from '../../tools/index';
import { MemoryStepStore } from '../helpers/rig';
import { realDockerProcess } from './real-process';

const dockerAvailable = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const enabled = process.env.ETHOS_DESKTOP_IT === '1';
const dumpDir = process.env.ETHOS_DESKTOP_IT_DUMP;

function findImage(): string | undefined {
  const fromEnv = process.env.ETHOS_DESKTOP_IMAGE;
  if (fromEnv) return fromEnv;
  const out = execFileSync('docker', ['images', '--format', '{{.Repository}}@{{.Digest}}'], {
    encoding: 'utf8',
  });
  return out.split('\n').find((l) => l.includes('ethos-desktop@sha256:'));
}

interface Step {
  name: string;
  args: Record<string, unknown>;
}

const TEXT = 'hello from the ethos loop';

const SCRIPT: Step[] = [
  { name: 'desktop_screenshot', args: {} },
  // Openbox root menu: entries are 22 px tall: "Web browser (Chromium)" is 11 px below the click point, "Terminal" 33 px.
  { name: 'desktop_click', args: { x: 600, y: 400, button: 'right', effect: 'none' } },
  { name: 'desktop_click', args: { x: 650, y: 433, effect: 'none' } },
  { name: 'desktop_wait', args: { seconds: 2, effect: 'none' } },
  { name: 'desktop_type', args: { text: 'mousepad &\n', effect: 'none' } },
  { name: 'desktop_wait', args: { seconds: 5, effect: 'none' } },
  { name: 'desktop_type', args: { text: TEXT, effect: 'edit' } },
  { name: 'desktop_key', args: { keys: 'ctrl+s', effect: 'edit' } },
  { name: 'desktop_wait', args: { seconds: 2, effect: 'none' } },
  { name: 'desktop_type', args: { text: '/home/ethos/Outbox/note.txt', effect: 'edit' } },
  // A GTK dialog ignores a newline typed with the text: press Return as a key.
  { name: 'desktop_key', args: { keys: 'Return', effect: 'edit' } },
  { name: 'desktop_wait', args: { seconds: 2, effect: 'none' } },
  { name: 'desktop_get_file', args: { name: 'note.txt' } },
];

describe.skipIf(!dockerAvailable || !enabled)(
  'desktop tools through a real AgentLoop (docker)',
  { timeout: 300_000 },
  () => {
    const sessionId = `loop-it-${process.pid}`;
    let manager: DesktopSessionManager | undefined;
    const makeManager = (): DesktopSessionManager => {
      const image = findImage();
      if (!image) throw new Error('no ethos-desktop image: set ETHOS_DESKTOP_IMAGE');
      manager = createDesktopSessionManager({
        host: new DockerDesktopHost({
          dockerBin: 'docker',
          readyTimeoutMs: 60_000,
          ...realDockerProcess,
        }),
        image,
        variant: 'base',
        resolution: { width: 1280, height: 800 },
        network: 'none',
        limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
        idleTimeoutMin: 20,
        maxStepsPerRun: 80,
        maxRunMinutes: 30,
        takeoverWaitMs: 60_000,
      });
      return manager;
    };

    afterAll(async () => {
      await manager?.disposeAll();
      spawnSync('docker', ['rm', '-f', containerNameFor(sessionId)], { stdio: 'ignore' });
    }, 60_000);

    it('opens mousepad, types, saves to Outbox and reads the file back', async () => {
      const storage = new InMemoryStorage();
      const store = new MemoryStepStore();
      const recorder = createDesktopRecorder({ store, storage, rootDir: '/data', frames: true });
      // The tools declare capabilities (plan 08 Task 3.2), so the registry needs a backends object, as in wiring.
      const registry = new DefaultToolRegistry({});
      for (const t of createDesktopTools({
        manager: makeManager(),
        recorder,
        storage,
        settle: { pollMs: 100, maxMs: 2000 },
      })) {
        registry.register(t);
      }

      const seen: Message[][] = [];
      let call = 0;
      const llm: LLMProvider = {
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
        async *complete(messages: Message[]): AsyncGenerator<CompletionChunk> {
          seen.push(JSON.parse(JSON.stringify(messages)));
          const step = SCRIPT[call++];
          if (!step) {
            yield { type: 'text_delta', text: 'done' };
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

      const loop = new AgentLoop({
        llm,
        tools: registry,
        session: new InMemorySessionStore(),
        safety: createTestSafety(),
        options: { maxToolCallsPerTurn: 100, maxIdenticalToolCalls: 50 },
      });

      const toolEnds: Array<Extract<AgentEvent, { type: 'tool_end' }>> = [];
      for await (const ev of loop.run('write a note in a text editor', {
        sessionKey: sessionId,
        runImageWindow: { keep: 3, ceiling: 6 },
      })) {
        if (ev.type === 'tool_end') toolEnds.push(ev);
      }

      if (dumpDir) {
        mkdirSync(dumpDir, { recursive: true });
        for (const row of store.rows) {
          if (row.framePath) {
            const bytes = await storage.readBytes(join('/data', row.framePath));
            if (bytes) writeFileSync(join(dumpDir, `step-${row.step}-${row.tool}.png`), bytes);
          }
        }
      }

      // Screenshots reached the model as image blocks after tool results, and aging kept the window small.
      const last = JSON.stringify(seen.at(-1));
      expect(last).toContain('"type":"image"');
      expect((last.match(/"type":"image"/g) ?? []).length).toBeLessThanOrEqual(6);
      expect(toolEnds.filter((e) => !e.ok).map((e) => `${e.toolName}: ${e.error}`)).toEqual([]);
      expect(toolEnds.map((e) => `${e.toolName}:${e.ok}`)).toEqual(
        SCRIPT.map((s) => `${s.name}:true`),
      );

      // The saved file made it out through desktop_get_file and into Storage, byte for byte.
      const cwd = process.cwd();
      expect(await storage.read(join(cwd, 'desktop-files', 'note.txt'))).toBe(TEXT);
      // Every screen step was recorded with a frame; the typed text is stored (it is not a secret).
      expect(store.rows.filter((r) => r.framePath).length).toBeGreaterThanOrEqual(10);
    });
  },
);
