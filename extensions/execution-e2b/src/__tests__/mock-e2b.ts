// A mock `E2BClientLike` (not a test file itself): E2B's semantics — pause
// modes, connect-resumes, metadata list, kill-returns-boolean, error names —
// over the Wave 0 fake provider's in-memory machine, so the contract kit can
// run real commands without a network. Every call is recorded.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { CredentialProxyRule, SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { E2BClientLike, E2BConnection } from '../client-like';

export interface MockCall {
  method: string;
  args: unknown[];
}

/** Shaped like the SDK's errors: they set `name` (and `statusCode` for API errors). */
export class MockE2BError extends Error {
  readonly statusCode: number | undefined;
  constructor(name: string, message: string, statusCode?: number) {
    super(message);
    this.name = name;
    this.statusCode = statusCode;
  }
}

export interface MockE2B {
  factory: (conn: E2BConnection) => E2BClientLike;
  client: E2BClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: E2BConnection[];
  faults: {
    pauseBusy: number;
    guestUnresponsive: boolean;
    malformedInfo: boolean;
    /** `list` ignores the metadata query (a server that drops the filter). */
    listIgnoresQuery: boolean;
  };
}

const h = (id: string): SandboxHandle => ({ providerId: id });
const SPEC: SandboxSpec = {
  workspaceKey: 'mock',
  template: 'base',
  cpu: 2,
  memoryMb: 512,
  egress: { mode: 'open', honoured: true },
  tags: {},
  backstopIdleMs: 300_000,
};

export function createMockE2B(opts: { gitRemotes?: Record<string, FakeGitRemote> } = {}): MockE2B {
  const fake = createFakeSandboxProvider({
    mode: 'memory',
    snapshot: true,
    egress: 'cidr+domain',
    // E2B's egress proxy, simulated: `updateNetwork` rules become the fake's provider-side rules.
    credentialProxy: true,
    deleteSnapshot: true,
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const connections: E2BConnection[] = [];
  const faults = {
    pauseBusy: 0,
    guestUnresponsive: false,
    malformedInfo: false,
    listIgnoresQuery: false,
  };
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (id: string) => new MockE2BError('SandboxNotFoundError', `${id} not found`, 404);
  const state = (id: string) => fake.status(h(id));
  const boxOf = async (id: string) => (await fake.list({})).find((b) => b.handle.providerId === id);
  const info = async (id: string) => {
    const b = await boxOf(id);
    if (!b) throw notFound(id);
    if (faults.malformedInfo) return { sandboxId: id, state: 'exploded' };
    return {
      sandboxId: id,
      templateId: 'base',
      metadata: b.tags,
      startedAt: new Date(b.createdAt),
      endAt: new Date(b.createdAt + 300_000),
      state: b.state === 'hibernated' ? 'paused' : 'running',
      cpuCount: 2,
      memoryMB: 512,
      envdVersion: '0.5.0',
    };
  };

  const client: E2BClientLike = {
    async create(o) {
      log('create', o);
      const fromSnapshot = o.template?.startsWith('fake-snap-') ? o.template : undefined;
      const handle = await fake.create({
        ...SPEC,
        template: o.template ?? 'base',
        tags: { ...(o.metadata ?? {}) },
        ...(fromSnapshot ? { fromSnapshot } : {}),
      });
      return { sandboxId: handle.providerId };
    },
    async connect(id, o) {
      log('connect', id, o);
      const s = await state(id);
      if (s === 'gone') throw notFound(id);
      if (faults.guestUnresponsive && o.onResume !== 'reboot') {
        throw new MockE2BError('GuestUnresponsiveError', 'guest agent unresponsive at pause', 409);
      }
      if (s === 'hibernated') await fake.restore(h(id), SPEC);
      return { sandboxId: id };
    },
    async run(id, cmd, o) {
      log('run', id, cmd, o);
      if ((await state(id)) !== 'running') {
        throw new MockE2BError('SandboxNotRunningError', `${id} is not running`);
      }
      let exitCode = -1;
      for await (const c of fake.exec(h(id), cmd, {
        env: o.envs,
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
        ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
      })) {
        if (c.stream === 'stdout') o.onStdout(c.data);
        else if (c.stream === 'stderr') o.onStderr(c.data);
        else if (c.stream === 'exit') exitCode = c.code;
      }
      return { exitCode };
    },
    async readFile(id, path) {
      log('readFile', id, path);
      try {
        return await fake.readFile(h(id), path);
      } catch {
        throw new MockE2BError('FileNotFoundError', `${path} not found`);
      }
    },
    async writeFile(id, path, data) {
      log('writeFile', id, path);
      await fake.writeFile(h(id), path, data);
    },
    async pause(id, o) {
      log('pause', id, o);
      const s = await state(id);
      if (s === 'gone') throw notFound(id);
      if (faults.pauseBusy > 0) {
        faults.pauseBusy--;
        throw new MockE2BError('ServiceBusyError', 'guest agent did not answer', 503);
      }
      if (s === 'hibernated') return false;
      await fake.hibernate(h(id), o.mode === 'full' ? 'memory' : 'filesystem');
      return true;
    },
    async setTimeout(id, ms) {
      log('setTimeout', id, ms);
      if ((await state(id)) === 'gone') throw notFound(id);
    },
    async kill(id) {
      log('kill', id);
      if ((await state(id)) === 'gone') return false;
      await fake.destroy(h(id));
      return true;
    },
    async getInfo(id) {
      log('getInfo', id);
      return info(id);
    },
    async list(q) {
      log('list', q);
      const boxes = await fake.list(faults.listIgnoresQuery ? {} : q.metadata);
      const out: unknown[] = [];
      for (const b of boxes) {
        const i = await info(b.handle.providerId);
        if (faults.malformedInfo || q.state.some((st) => st === i.state)) out.push(i);
      }
      return out;
    },
    async createSnapshot(id, o) {
      log('createSnapshot', id, o);
      const snap = fake.snapshot;
      if (!snap) throw new Error('mock fake has no snapshot');
      const r = await snap(h(id), null);
      return { snapshotId: r.snapshotRef, names: [] };
    },
    async deleteSnapshot(snapshotId) {
      log('deleteSnapshot', snapshotId);
      // The SDK answers `false` for an unknown snapshot rather than throwing (d.ts:10724).
      const known = fake.control.snapshotRefs().includes(snapshotId);
      await fake.deleteSnapshot?.(snapshotId);
      return known;
    },
    async updateNetwork(id, network) {
      log('updateNetwork', id, network);
      if ((await state(id)) !== 'running') throw notFound(id);
      const rules: CredentialProxyRule[] = [];
      const entries =
        network.rules instanceof Map ? [...network.rules] : Object.entries(network.rules ?? {});
      for (const [host, list] of entries) {
        for (const rule of list) {
          const t = typeof rule.transform === 'function' ? undefined : rule.transform;
          for (const [header, value] of Object.entries(t?.headers ?? {})) {
            rules.push({ name: 'E2B_RULE', hosts: [host], header, value });
          }
        }
      }
      await fake.bindCredentialProxy?.(h(id), { mode: 'open', honoured: true }, rules);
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
