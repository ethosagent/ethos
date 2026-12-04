// plan 08 Task 8.2: the desktop eval rig. A fake host stands in for Docker: the rig starts sessions in
// eval mode (variant eval, `eval: true`, network none), registers the desktop tools on the loop's registry,
// routes the environment's ops through the manager, and releases everything on close.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import { parseDesktopTask } from '@ethosagent/eval-harness';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopStartSpec,
} from '@ethosagent/tools-desktop';
import type { AgentEvent, Tool } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDesktopEvalRig } from '../eval-desktop';

const IMAGE = `x/ethos-desktop@sha256:${'b'.repeat(64)}`;

class FakeHost implements DesktopHost {
  readonly kind = 'fake';
  specs: DesktopStartSpec[] = [];
  ops: DesktopOp[] = [];
  stopped: string[] = [];
  async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    this.specs.push(spec);
    const channel: DesktopChannel = {
      request: async <T>(op: DesktopOp): Promise<T> => {
        this.ops.push(op);
        const reply: unknown =
          op.op === 'hello'
            ? { ok: true, v: 1, screen: { width: 1280, height: 800 } }
            : op.op === 'eval_check'
              ? { ok: true, pass: true, evidence: 'fine' }
              : { ok: true };
        return reply as T;
      },
      async close() {},
    };
    const id = `ctr-${spec.sessionKey}`;
    return {
      id,
      openChannel: async () => channel,
      openVnc: async () => {
        throw new Error('unused');
      },
      stop: async () => {
        this.stopped.push(id);
      },
    };
  }
  async listOwned() {
    return [];
  }
  async remove() {}
}

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return logger;
  },
};

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'eval-desktop-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function build(host: FakeHost, runTurns: AgentEvent[] = []) {
  const hooks = new DefaultHookRegistry();
  const registered: Tool[] = [];
  const loop = {
    hooks,
    async *run(_p: string, o: { sessionKey?: string } = {}): AsyncGenerator<AgentEvent> {
      await hooks.fireVoid('session_start', {
        sessionId: 'sid-1',
        sessionKey: String(o.sessionKey),
        platform: 'cli',
      });
      for (const e of runTurns) yield e;
      yield { type: 'done', text: 'ok', turnCount: 1 };
    },
  };
  return {
    hooks,
    registered,
    make: () =>
      createDesktopEvalRig({
        loop,
        tools: { register: (t) => registered.push(t) },
        desktop: { enabled: false, recording: { frames: false } },
        image: IMAGE,
        dataDir,
        storage: new InMemoryStorage(),
        log: logger,
        readFixture: async () => Buffer.from('fx'),
        host,
      }),
  };
}

const parse = (raw: unknown) => {
  const r = parseDesktopTask(raw);
  if (!r.ok) throw new Error(r.error);
  return r.task;
};

describe('createDesktopEvalRig', () => {
  it('registers the desktop tools on the loop registry, even with desktop.enabled false', async () => {
    const { make, registered } = build(new FakeHost());
    const rig = await make();
    expect(registered.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'desktop_screenshot',
        'desktop_click',
        'desktop_type',
        'desktop_key',
      ]),
    );
    await rig.close();
  });

  it('runs a task: eval-mode session, setup and verifier ops through the manager, container stopped', async () => {
    const host = new FakeHost();
    const { make } = build(host, [{ type: 'text_delta', text: 'finished' }]);
    const rig = await make();
    const res = await rig.runner.runTask(
      parse({
        id: 'wiring-task',
        instruction: 'do it',
        variant: 'base',
        network: 'none',
        setup: [{ type: 'put_file', src: 'fixtures/a', dest: 'Inbox/a' }],
        verifier: [{ type: 'file_exists', path: 'Outbox/a' }],
        tags: ['t'],
      }),
    );
    expect(host.specs).toHaveLength(1);
    expect(host.specs[0]).toMatchObject({
      sessionKey: 'sid-1',
      variant: 'eval',
      eval: true,
      network: 'none',
      image: IMAGE,
    });
    expect(host.ops.map((o) => o.op)).toEqual(['hello', 'eval_setup', 'eval_check']);
    expect(res.metrics.success).toBe(true);
    expect(res.reply).toContain('finished');
    expect(host.stopped).toEqual(['ctr-sid-1']);
    await rig.close();
  });

  it('close unregisters the approval hook the runner added', async () => {
    const { make, hooks } = build(new FakeHost());
    const rig = await make();
    expect(hooks.hasHandlers('modifying', 'before_tool_call')).toBe(true);
    await rig.close();
    expect(hooks.hasHandlers('modifying', 'before_tool_call')).toBe(false);
  });
});
