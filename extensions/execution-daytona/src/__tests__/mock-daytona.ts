// A mock `DaytonaClientLike` (not a test file itself): Daytona's semantics (stop keeps the
// disk, pause keeps memory on a linux-vm, start resumes either, labels filter list, stdout-only
// command results, error class names) over the Wave 0 fake provider's in-memory machine, so the
// contract kit can run real commands without a network. Every call is recorded.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { DaytonaClientLike, DaytonaConnection } from '../client-like';

export interface MockCall {
  method: string;
  args: unknown[];
}

/** Shaped like the SDK's errors: `name` is the class name; API errors carry `statusCode`. */
export class MockDaytonaError extends Error {
  readonly statusCode: number | undefined;
  constructor(name: string, message: string, statusCode?: number) {
    super(message);
    this.name = name;
    this.statusCode = statusCode;
  }
}

export interface MockDaytona {
  factory: (conn: DaytonaConnection) => DaytonaClientLike;
  client: DaytonaClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: DaytonaConnection[];
  /** The state each box rests in once stopped or paused; `snapshot` names the seed snapshots. */
  faults: {
    malformedInfo: boolean;
    /** `list` ignores the label filter (a server that drops it). */
    listIgnoresQuery: boolean;
    /** The next box reports this `target`. */
    target: string | undefined;
    /** Boxes are containers: `sandboxClass` is `container` and pause is not offered. */
    container: boolean;
    /** `updateNetworkSettings` fails (a runner that cannot apply the rules). */
    networkUpdateFails: boolean;
  };
}

const h = (id: string): SandboxHandle => ({ providerId: id });
const SPEC: SandboxSpec = {
  workspaceKey: 'mock',
  template: 'default',
  cpu: 2,
  memoryMb: 512,
  egress: { mode: 'open', honoured: true },
  tags: {},
  backstopIdleMs: 300_000,
};

export function createMockDaytona(
  opts: { memory?: boolean; gitRemotes?: Record<string, FakeGitRemote> } = {},
): MockDaytona {
  const fake = createFakeSandboxProvider({
    mode: opts.memory ? 'memory' : 'filesystem',
    snapshot: true,
    egress: 'cidr',
    stdin: false,
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const snapshots = new Map<string, string>();
  const connections: DaytonaConnection[] = [];
  const faults: MockDaytona['faults'] = {
    malformedInfo: false,
    listIgnoresQuery: false,
    target: undefined,
    container: false,
    networkUpdateFails: false,
  };
  // How each hibernated box was parked: the fake only knows `hibernated`.
  const parked = new Map<string, 'paused' | 'stopped'>();
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (id: string) =>
    new MockDaytonaError('DaytonaNotFoundError', `${id} not found`, 404);
  const state = (id: string) => fake.status(h(id));
  const boxOf = async (id: string) => (await fake.list({})).find((b) => b.handle.providerId === id);
  const info = async (id: string) => {
    const b = await boxOf(id);
    if (!b) throw notFound(id);
    if (faults.malformedInfo) return { id, state: 42 };
    return {
      id,
      state: b.state === 'running' ? 'started' : (parked.get(id) ?? 'stopped'),
      target: faults.target,
      labels: b.tags,
      createdAt: new Date(b.createdAt).toISOString(),
      sandboxClass: faults.container ? 'container' : 'linux-vm',
    };
  };

  const client: DaytonaClientLike = {
    async create(o) {
      log('create', o);
      // Daytona snapshots are named by the caller; the fake names its own.
      const named = o.snapshot ? snapshots.get(o.snapshot) : undefined;
      const fromSnapshot = named ?? (o.snapshot?.startsWith('fake-snap-') ? o.snapshot : undefined);
      const handle = await fake.create({
        ...SPEC,
        tags: { ...(o.labels ?? {}) },
        ...(fromSnapshot ? { fromSnapshot } : {}),
      });
      return info(handle.providerId);
    },
    async get(id) {
      log('get', id);
      return info(id);
    },
    async start(id) {
      log('start', id);
      const s = await state(id);
      if (s === 'gone') throw notFound(id);
      if (s === 'hibernated') await fake.restore(h(id), SPEC);
      parked.delete(id);
    },
    async stop(id) {
      log('stop', id);
      if ((await state(id)) === 'gone') throw notFound(id);
      await fake.hibernate(h(id), 'filesystem');
      parked.set(id, 'stopped');
    },
    async pause(id) {
      log('pause', id);
      if ((await state(id)) === 'gone') throw notFound(id);
      if (faults.container) {
        throw new MockDaytonaError('DaytonaConflictError', 'class does not support pausing', 409);
      }
      await fake.hibernate(h(id), 'memory');
      parked.set(id, 'paused');
    },
    async delete(id) {
      log('delete', id);
      if ((await state(id)) === 'gone') throw notFound(id);
      await fake.destroy(h(id));
      parked.delete(id);
    },
    async run(id, cmd, o) {
      log('run', id, cmd, o);
      if ((await state(id)) !== 'running') {
        throw new MockDaytonaError('DaytonaConflictError', `${id} is not started`, 409);
      }
      let exitCode = -1;
      let out = '';
      for await (const c of fake.exec(h(id), cmd, {
        env: o.envs,
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
      })) {
        // `executeCommand` returns one `result`: stdout only, no separate stderr.
        if (c.stream === 'stdout') out += c.data;
        else if (c.stream === 'exit') exitCode = c.code;
      }
      if (out) o.onStdout(out);
      return { exitCode };
    },
    async readFile(id, path) {
      log('readFile', id, path);
      try {
        return await fake.readFile(h(id), path);
      } catch {
        throw new MockDaytonaError('DaytonaFileNotFoundError', `${path} not found`, 404);
      }
    },
    async writeFile(id, path, data) {
      log('writeFile', id, path);
      await fake.writeFile(h(id), path, data);
    },
    async setAutoInterval(id, kind, minutes) {
      log('setAutoInterval', id, kind, minutes);
      if ((await state(id)) === 'gone') throw notFound(id);
    },
    async updateNetworkSettings(id, settings) {
      log('updateNetworkSettings', id, settings);
      if ((await state(id)) === 'gone') throw notFound(id);
      if (faults.networkUpdateFails) {
        throw new MockDaytonaError('DaytonaInternalServerError', 'runner unreachable', 500);
      }
    },
    async refreshActivity(id) {
      log('refreshActivity', id);
      if ((await state(id)) === 'gone') throw notFound(id);
    },
    async list(labels) {
      log('list', labels);
      const boxes = await fake.list(faults.listIgnoresQuery ? {} : labels);
      const out: unknown[] = [];
      for (const b of boxes) out.push(await info(b.handle.providerId));
      return out;
    },
    async createSnapshot(id, name) {
      log('createSnapshot', id, name);
      const snap = fake.snapshot;
      if (!snap) throw new Error('mock fake has no snapshot');
      const r = await snap(h(id), null);
      snapshots.set(name, r.snapshotRef);
    },
  };
  return {
    factory: (conn) => {
      connections.push(conn);
      return client;
    },
    client,
    fake,
    calls,
    connections,
    faults,
  };
}
