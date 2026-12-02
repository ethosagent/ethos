import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { Tool, ToolContext, ToolResult } from '@ethosagent/types';
import { DesktopError } from '../../errors';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopOp,
  DesktopStartSpec,
  OwnedContainer,
} from '../../host/types';
import { createDesktopSessionManager, type DesktopManagerOptions } from '../../manager';
import { createDesktopRecorder, type DesktopStepRow, type DesktopStepStore } from '../../recorder';
import { createDesktopTools } from '../../tools/index';

/** A real PNG (1x1): the magic bytes are what the tests check. */
export const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export type OpHandler = (op: DesktopOp, signal?: AbortSignal) => unknown | Promise<unknown>;

export class FakeHost implements DesktopHost {
  readonly kind = 'fake';
  ops: DesktopOp[] = [];
  ocrText = 'File Edit Search View';
  title = 'Untitled - Mousepad';
  /** Overrides the default reply for one op name. */
  handlers = new Map<string, OpHandler>();
  files = new Map<string, Buffer>();

  async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    const channel: DesktopChannel = {
      request: async <T>(op: DesktopOp, signal?: AbortSignal): Promise<T> => {
        this.ops.push(op);
        const custom = this.handlers.get(op.op);
        const reply: unknown = custom ? await custom(op, signal) : this.defaultReply(op);
        // The reply is a plain object whose shape the caller parses defensively.
        return reply as T;
      },
      async close() {},
    };
    return {
      id: `ctr-${spec.sessionKey}`,
      openChannel: async () => channel,
      openVnc: async () => {
        throw new Error('not used');
      },
      stop: async () => {},
    };
  }
  async listOwned(): Promise<OwnedContainer[]> {
    return [];
  }
  async remove() {}

  private defaultReply(op: DesktopOp): unknown {
    switch (op.op) {
      case 'hello':
        return { ok: true, v: 1, screen: { width: 1280, height: 800 }, eval: false };
      case 'screenshot':
        return {
          ok: true,
          mime: 'image/png',
          width: 1280,
          height: 800,
          data: PNG_B64,
          sha256: 'sha-frame',
        };
      case 'ocr':
        return { ok: true, text: this.ocrText, words: [], sha256: 'sha-frame', cached: false };
      case 'active_window':
        return { ok: true, title: this.title };
      case 'settle':
        return { ok: true, settled: true, waitedMs: 0, frames: 2, sha256: 'sha-frame' };
      case 'file_put': {
        const name = String(op.name);
        const chunk = Buffer.from(String(op.data), 'base64');
        const prev =
          op.append === true ? (this.files.get(name) ?? Buffer.alloc(0)) : Buffer.alloc(0);
        const next = Buffer.concat([prev, chunk]);
        this.files.set(name, next);
        return { ok: true, path: `/home/ethos/Inbox/${name}`, size: next.length };
      }
      case 'file_get': {
        const name = String(op.name);
        const buf = this.files.get(name);
        if (!buf) throw new DesktopError('not_found', `no such file ${name}`);
        const offset = Number(op.offset ?? 0);
        const slice = buf.subarray(offset, offset + Number(op.length ?? buf.length));
        return {
          ok: true,
          data: slice.toString('base64'),
          eof: offset + slice.length >= buf.length,
        };
      }
      default:
        return { ok: true };
    }
  }
}

export class MemoryStepStore implements DesktopStepStore {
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
  async prune(cutoffMs: number) {
    const gone = this.rows.filter((r) => r.ts < cutoffMs);
    this.rows = this.rows.filter((r) => r.ts >= cutoffMs);
    return gone.flatMap((r) => (r.framePath ? [r.framePath] : []));
  }
}

export function makeCtx(over: Partial<ToolContext> = {}): ToolContext {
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
    ...over,
  };
}

export function rig(
  over: { manager?: Partial<DesktopManagerOptions>; frames?: boolean; available?: boolean } = {},
) {
  const host = new FakeHost();
  const manager = createDesktopSessionManager({
    host,
    image: `x@sha256:${'a'.repeat(64)}`,
    variant: 'base',
    resolution: { width: 1280, height: 800 },
    network: 'none',
    limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
    idleTimeoutMin: 20,
    maxStepsPerRun: 80,
    maxRunMinutes: 30,
    takeoverWaitMs: 2000,
    ...over.manager,
  });
  const storage = new InMemoryStorage();
  const store = new MemoryStepStore();
  const recorder = createDesktopRecorder({
    store,
    storage,
    rootDir: '/data',
    frames: over.frames ?? true,
  });
  const tools = createDesktopTools({
    manager,
    recorder,
    storage,
    settle: { pollMs: 100, maxMs: 2000 },
    ...(over.available === false
      ? { availability: () => ({ ok: false as const, reason: 'Docker is not available' }) }
      : {}),
  });
  const tool = (name: string): Tool => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  const call = (name: string, args: unknown, ctx: ToolContext = makeCtx()): Promise<ToolResult> =>
    tool(name).execute(args, ctx);
  return { host, manager, storage, store, recorder, tools, tool, call };
}

export function okValue(r: ToolResult): string {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.error}`);
  return r.value;
}
