// plan 08 Task 3.4: the desktop composition is built only when `desktop.enabled`, joins the sqlite
// step store to the recorder, reports Docker absence by name, ends a run on `agent_done` and
// disposes the manager with the composition root.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClarifyBridge,
  DefaultHookRegistry,
  DefaultPersonalityRegistry,
  FileClarifyStore,
} from '@ethosagent/core';
import { SqliteDesktopSteps } from '@ethosagent/session-sqlite';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopStartSpec,
} from '@ethosagent/tools-desktop';
import type { BeforeToolCallPayload, ToolContext } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeDesktop } from '../compose-desktop';
import { DisposerStack } from '../disposer-stack';

const IMAGE = `x/ethos-desktop@sha256:${'a'.repeat(64)}`;

class FakeHost implements DesktopHost {
  readonly kind = 'fake';
  starts = 0;
  stopped: string[] = [];
  listed = 0;
  proxyOpen?: (req: { host: string; port: number; streamId: number }) => void;
  async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    this.starts++;
    const channel: DesktopChannel = {
      request: async <T>(op: DesktopOp): Promise<T> => {
        const reply: unknown =
          op.op === 'hello'
            ? { ok: true, v: 1, screen: { width: 1280, height: 800 } }
            : { ok: true };
        return reply as T;
      },
      onProxyOpen: (cb) => {
        this.proxyOpen = cb;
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
    this.listed++;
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
  dataDir = mkdtempSync(join(tmpdir(), 'ethos-compose-desktop-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function build(
  over: {
    enabled?: boolean;
    network?: 'none' | 'proxy';
    docker?: boolean;
    context?: { keepScreenshots: number; ceiling: number };
    personalities?: DefaultPersonalityRegistry;
    activePersonalityId?: string;
  } = {},
) {
  const host = new FakeHost();
  const hooks = new DefaultHookRegistry();
  const disposers = new DisposerStack();
  const composition = composeDesktop({
    desktop: {
      enabled: over.enabled ?? true,
      image: IMAGE,
      ...(over.network ? { network: over.network } : {}),
      ...(over.context ? { context: over.context } : {}),
    },
    dataDir,
    storage: new InMemoryStorage(),
    hooks,
    personalities: over.personalities ?? new DefaultPersonalityRegistry(),
    activePersonalityId: over.activePersonalityId,
    disposers,
    log: logger,
    dockerAvailable: over.docker ?? true,
    host,
  });
  return { host, hooks, disposers, composition };
}

function ctx(): ToolContext {
  return {
    sessionId: 's1',
    sessionKey: 'cli:s1',
    platform: 'cli',
    workingDir: '/work',
    currentTurn: 0,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 80_000,
  };
}

describe('composeDesktop', () => {
  it('registers nothing and builds nothing when desktop.enabled is false', () => {
    const { composition, host } = build({ enabled: false });
    expect(composition).toBeUndefined();
    expect(host.starts).toBe(0);
  });

  it('with Docker present registers all eleven tools and runs the start-up reaper', async () => {
    const { composition, host } = build();
    expect(composition?.tools.map((t) => t.name).sort()).toEqual([
      'desktop_click',
      'desktop_drag',
      'desktop_get_file',
      'desktop_key',
      'desktop_move',
      'desktop_put_file',
      'desktop_screenshot',
      'desktop_scroll',
      'desktop_type',
      'desktop_wait',
      'desktop_zoom',
    ]);
    for (const t of composition?.tools ?? []) expect(t.isAvailable?.()).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(host.listed).toBe(1);
  });

  it('without Docker every tool is unavailable and the failure names Docker; no reaper runs', async () => {
    const { composition, host } = build({ docker: false });
    const tool = composition?.tools.find((t) => t.name === 'desktop_screenshot');
    expect(tool?.isAvailable?.()).toBe(false);
    const r = await tool?.execute({}, ctx());
    expect(r).toMatchObject({
      ok: false,
      code: 'not_available',
      error: expect.stringContaining('Docker'),
    });
    expect(host.starts).toBe(0);
    expect(host.listed).toBe(0);
  });

  it('registers desktop_request_takeover only with a clarify bridge, and exposes the view registry', () => {
    expect(build().composition?.tools.map((t) => t.name)).not.toContain('desktop_request_takeover');
    const withBridge = composeDesktop({
      desktop: { enabled: true, image: IMAGE },
      dataDir,
      storage: new InMemoryStorage(),
      hooks: new DefaultHookRegistry(),
      personalities: new DefaultPersonalityRegistry(),
      activePersonalityId: undefined,
      disposers: new DisposerStack(),
      log: logger,
      dockerAvailable: false,
      host: new FakeHost(),
      clarifyBridge: new ClarifyBridge(new FileClarifyStore(new InMemoryStorage(), '/c')),
    });
    expect(withBridge?.tools.map((t) => t.name)).toContain('desktop_request_takeover');
    expect(withBridge?.viewRegistry).toBe(withBridge?.manager.viewRegistry());
  });

  it('a person taking over through the view registry is recorded as a human row in sessions.db', async () => {
    const { composition } = build();
    await composition?.manager.ensure('s1');
    await composition?.viewRegistry.takeover('s1', 'v1');
    composition?.viewRegistry.handback('s1', 'v1');
    await new Promise((r) => setTimeout(r, 50));
    const steps = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
    const rows = await steps.listSteps('s1');
    steps.close();
    expect(rows.map((r) => [r.actor, r.tool])).toEqual([
      ['human', 'desktop_takeover'],
      ['human', 'desktop_handback'],
    ]);
  });

  it('exposes desktop.context.* as the run image window', () => {
    expect(build().composition?.runImageWindow).toEqual({ keep: 3, ceiling: 6 });
    expect(
      build({ context: { keepScreenshots: 2, ceiling: 4 } }).composition?.runImageWindow,
    ).toEqual({
      keep: 2,
      ceiling: 4,
    });
  });

  it('disposing the composition root stops every desktop', async () => {
    const { composition, host, disposers } = build();
    await composition?.manager.ensure('s1');
    await disposers.dispose();
    expect(host.stopped).toEqual(['ctr-s1']);
  });

  it('agent_done ends the run: the next step belongs to run 2', async () => {
    const { composition, hooks } = build();
    const m = composition?.manager;
    await m?.ensure('s1');
    expect(m?.nextStep('s1')).toEqual({ runSeq: 1, step: 1 });
    await hooks.fireVoid('agent_done', { sessionId: 's1', text: '', turnCount: 1 });
    expect(m?.nextStep('s1')).toEqual({ runSeq: 2, step: 1 });
  });

  it('proxy mode: a refused host is recorded as a system row of the session', async () => {
    const { composition, host, hooks } = build({ network: 'proxy' });
    await hooks.fireVoid('session_start', { sessionId: 's1', sessionKey: 'k', platform: 'cli' });
    await composition?.manager.ensure('s1');
    host.proxyOpen?.({ host: '169.254.169.254', port: 80, streamId: 1 });
    await new Promise((r) => setTimeout(r, 50));
    const steps = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
    const rows = await steps.listSteps('s1');
    steps.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: 'system', tool: 'proxy_refused' });
    expect(rows[0]?.argsJson).toContain('169.254.169.254');
  });

  it('the risk classifier flags a declared send effect', async () => {
    const { composition } = build();
    const payload: BeforeToolCallPayload = {
      sessionId: 's1',
      toolCallId: 't1',
      toolName: 'desktop_click',
      args: { x: 1, y: 1, effect: 'send' },
    };
    expect(await composition?.riskClassifier(payload)).toContain('send');
  });

  it('records the approval outcome: granted on the executed row, denied on a refused call (D17)', async () => {
    const { composition, hooks } = build();
    const m = composition?.manager;
    await m?.ensure('s1');
    const flagged = (id: string): BeforeToolCallPayload => ({
      sessionId: 's1',
      toolCallId: id,
      toolName: 'desktop_click',
      args: { x: 1, y: 1, effect: 'send' },
    });
    // Approved: the classifier flagged it, then it executed.
    expect(await composition?.riskClassifier(flagged('ok1'))).not.toBeNull();
    const click = composition?.tools.find((t) => t.name === 'desktop_click');
    await click?.execute(
      { x: 1, y: 1, effect: 'send', screenshot: false },
      { ...ctx(), toolCallId: 'ok1' },
    );
    // Denied: flagged, then refused; the after_tool_call fires with `rejected`.
    expect(await composition?.riskClassifier(flagged('no1'))).not.toBeNull();
    await hooks.fireVoid('after_tool_call', {
      sessionId: 's1',
      toolCallId: 'no1',
      toolName: 'desktop_click',
      args: { x: 1, y: 1, effect: 'send' },
      workingDir: '/work',
      result: { ok: false, error: 'approval denied', code: 'execution_failed' },
      durationMs: 0,
      rejected: true,
    });
    // An unflagged, refused call is not an approval event.
    await hooks.fireVoid('after_tool_call', {
      sessionId: 's1',
      toolCallId: 'plain',
      toolName: 'desktop_click',
      args: { x: 1, y: 1, effect: 'none' },
      workingDir: '/work',
      result: { ok: false, error: 'x', code: 'execution_failed' },
      durationMs: 0,
      rejected: true,
    });
    const steps = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
    const rows = await steps.listSteps('s1');
    steps.close();
    expect(rows.map((r) => [r.tool, r.approval, r.actor])).toEqual([
      ['desktop_click', 'granted', 'agent'],
      ['desktop_click', 'denied', 'agent'],
    ]);
    expect(rows[1]?.framePath).toBeNull();
  });

  describe('proxy mode is an allowlist, never an open door (DSK-003)', () => {
    async function open(host: string, personalities?: DefaultPersonalityRegistry, active?: string) {
      const b = build({
        network: 'proxy',
        ...(personalities ? { personalities } : {}),
        ...(active ? { activePersonalityId: active } : {}),
      });
      await b.hooks.fireVoid('session_start', {
        sessionId: 's1',
        sessionKey: 'k',
        platform: 'cli',
        ...(active ? { personalityId: active } : {}),
      });
      await b.composition?.manager.ensure('s1');
      b.host.proxyOpen?.({ host, port: 80, streamId: 1 });
      await new Promise((r) => setTimeout(r, 100));
      const steps = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
      const rows = await steps.listSteps('s1');
      steps.close();
      return rows.filter((r) => r.tool === 'proxy_refused').map((r) => r.note ?? '');
    }

    it('a personality with no allow list gets no egress at all', async () => {
      const reg = new DefaultPersonalityRegistry();
      reg.define({ id: 'open', name: 'Open', description: '', safety: { network: {} } });
      const notes = await open('93.184.216.34', reg, 'open');
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain('deny list');
    });

    it('an unknown personality gets no egress at all', async () => {
      expect(await open('93.184.216.34')).toHaveLength(1);
    });

    it('a personality with an allow list is judged by it: a listed host passes the policy', async () => {
      const reg = new DefaultPersonalityRegistry();
      reg.define({
        id: 'web',
        name: 'Web',
        description: '',
        safety: { network: { allow: ['127.0.0.1'], allow_private_urls: true } },
      });
      const notes = await open('127.0.0.1', reg, 'web');
      // Past the policy: the only refusal left is the dial to a closed local port.
      expect(notes.every((n) => n.startsWith('connect failed'))).toBe(true);
    });
  });

  it('prunes recordings on an hourly timer, not only at start-up (DSK-009)', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-28T00:00:00Z'));
      const seed = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
      await seed.appendStep({
        sessionId: 's1',
        runSeq: 1,
        step: 1,
        ts: Date.now() - 400 * 86_400_000,
        actor: 'agent',
        tool: 'desktop_click',
        argsJson: '{}',
        effect: 'none',
        approval: 'none',
        framePath: null,
        ocrSha: null,
        guarded: false,
        note: null,
      });
      seed.close();
      const { disposers } = build({ docker: false });
      await vi.advanceTimersByTimeAsync(61 * 60_000);
      const check = new SqliteDesktopSteps(join(dataDir, 'sessions.db'));
      expect(await check.listSteps('s1')).toHaveLength(0);
      check.close();
      await disposers.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
