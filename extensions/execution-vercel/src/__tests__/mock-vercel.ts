// A mock `VercelClientLike` (not a test file itself): Vercel's semantics - a persistent
// sandbox that keeps its NAME across stop and resume, `stop` reporting the snapshot, a stopped
// sandbox that wakes on the next command, a snapshot that stops the box, a single-tag list
// filter, APIError-shaped failures - over the Wave 0 fake provider's in-memory machine, so the
// contract kit can run real commands without a network. Every call is recorded.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { CredentialProxyRule, SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { NetworkPolicy } from '@vercel/sandbox';
import type { VercelClientLike, VercelConnection } from '../client-like';

export interface MockCall {
  method: string;
  args: unknown[];
}

/** Shaped like the SDK's `APIError`: no `name`, a `response.status`, a `json.error.code`. */
export class MockApiError extends Error {
  readonly response: { status: number };
  readonly json: { error: { code: string } };
  constructor(status: number, code: string, message = code) {
    super(message);
    this.response = { status };
    this.json = { error: { code } };
  }
}

export interface MockVercel {
  factory: (conn: VercelConnection) => VercelClientLike;
  client: VercelClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: VercelConnection[];
  /** The network policy last saved or applied per sandbox. */
  policies: Map<string, NetworkPolicy>;
  /** The `expiresAt` the mock reports for a running sandbox, per name (epoch ms). */
  deadlines: Map<string, number>;
  faults: {
    /** `stop` reports no snapshot (a sandbox that is not persistent). */
    stopWithoutSnapshot: boolean;
    malformedInfo: boolean;
    /** `list` ignores the tag query (a server that drops the filter). */
    listIgnoresQuery: boolean;
    /** `resume` fails as an expired snapshot. */
    snapshotExpired: boolean;
    /** `extendTimeout` fails (the plan's longest session). */
    extendFails: boolean;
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

const OPEN = { mode: 'open' as const, honoured: true };

/** The header transforms of a record-form policy, as the fake's provider-side rules. */
function rulesOf(policy: NetworkPolicy): CredentialProxyRule[] {
  if (typeof policy === 'string' || !policy.allow || Array.isArray(policy.allow)) return [];
  const out: CredentialProxyRule[] = [];
  for (const [host, list] of Object.entries(policy.allow)) {
    for (const rule of list) {
      for (const t of rule.transform ?? []) {
        for (const [header, value] of Object.entries(t.headers ?? {})) {
          out.push({ name: 'VERCEL_RULE', hosts: [host], header, value });
        }
      }
    }
  }
  return out;
}

export function createMockVercel(
  opts: { gitRemotes?: Record<string, FakeGitRemote> } = {},
): MockVercel {
  const fake = createFakeSandboxProvider({
    mode: 'filesystem',
    snapshot: true,
    egress: 'cidr+domain',
    resumeIdentity: 'same',
    // Vercel's network proxy, simulated: record-form transforms become the fake's rules.
    credentialProxy: true,
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const connections: VercelConnection[] = [];
  const policies = new Map<string, NetworkPolicy>();
  const deadlines = new Map<string, number>();
  const faults = {
    stopWithoutSnapshot: false,
    malformedInfo: false,
    listIgnoresQuery: false,
    snapshotExpired: false,
    extendFails: false,
  };
  let snaps = 0;
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (id: string) => new MockApiError(404, 'sandbox_not_found', `${id} not found`);
  const state = (id: string) => fake.status(h(id));
  const boxOf = async (id: string) => (await fake.list({})).find((b) => b.handle.providerId === id);
  const info = async (id: string) => {
    const b = await boxOf(id);
    if (!b) throw notFound(id);
    if (faults.malformedInfo) return { name: id, status: 'exploded' };
    return {
      name: id,
      status: b.state === 'hibernated' ? 'stopped' : 'running',
      tags: b.tags,
      createdAt: b.createdAt,
      ...(b.state === 'running' && deadlines.has(id) ? { expiresAt: deadlines.get(id) } : {}),
    };
  };
  /** The SDK wakes a stopped persistent sandbox on any call that needs a session. */
  const wake = async (id: string) => {
    const s = await state(id);
    if (s === 'gone') throw notFound(id);
    if (s === 'hibernated') await fake.restore(h(id), SPEC);
  };

  const client: VercelClientLike = {
    async create(o) {
      log('create', o);
      const handle = await fake.create({
        ...SPEC,
        template: o.image ?? 'base',
        tags: { ...o.tags },
        ...(o.snapshotId ? { fromSnapshot: o.snapshotId } : {}),
      });
      policies.set(handle.providerId, o.networkPolicy);
      deadlines.set(handle.providerId, Date.now() + o.timeoutMs);
      return { name: handle.providerId };
    },
    async resume(name) {
      log('resume', name);
      if (faults.snapshotExpired) throw new MockApiError(410, 'snapshot_not_found');
      await wake(name);
    },
    async run(name, cmd, o) {
      log('run', name, cmd, o);
      await wake(name);
      // The fake shell has no chmod: the workspace-root command is only its mkdir half here.
      const command = o.sudo ? (cmd.split(' && ')[0] ?? cmd) : cmd;
      let exitCode = -1;
      for await (const c of fake.exec(h(name), command, {
        env: o.env,
        ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
        ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
      })) {
        if (c.stream === 'stdout') o.onStdout(c.data);
        else if (c.stream === 'stderr') o.onStderr(c.data);
        else if (c.stream === 'exit') exitCode = c.code;
      }
      return { exitCode };
    },
    async readFile(name, path) {
      log('readFile', name, path);
      await wake(name);
      try {
        return await fake.readFile(h(name), path);
      } catch {
        return null;
      }
    },
    async writeFile(name, path, data) {
      log('writeFile', name, path);
      await wake(name);
      await fake.writeFile(h(name), path, data);
    },
    async stop(name) {
      log('stop', name);
      const s = await state(name);
      if (s === 'gone') throw notFound(name);
      if (s === 'running') await fake.hibernate(h(name), 'filesystem');
      if (faults.stopWithoutSnapshot) return {};
      snaps++;
      return { snapshotId: `snap_stop_${snaps}` };
    },
    async delete(name) {
      log('delete', name);
      if ((await state(name)) === 'gone') return false;
      await fake.destroy(h(name));
      return true;
    },
    async getInfo(name) {
      log('getInfo', name);
      return info(name);
    },
    async list(tag) {
      log('list', tag);
      const boxes = await fake.list(
        faults.listIgnoresQuery || !tag ? {} : { [tag.key]: tag.value },
      );
      const out: unknown[] = [];
      for (const b of boxes) out.push(await info(b.handle.providerId));
      return out;
    },
    async extendTimeout(name, ms) {
      log('extendTimeout', name, ms);
      if (faults.extendFails) throw new MockApiError(400, 'timeout_too_long');
      await wake(name);
      deadlines.set(name, (deadlines.get(name) ?? Date.now()) + ms);
    },
    async setNetworkPolicy(name, policy) {
      log('setNetworkPolicy', name, policy);
      const s = await state(name);
      if (s === 'gone') throw notFound(name);
      policies.set(name, policy);
      // A running session applies it now; a stopped one keeps it for the next session.
      if (s === 'running') await fake.bindCredentialProxy?.(h(name), OPEN, rulesOf(policy));
    },
    async snapshot(name, o) {
      log('snapshot', name, o);
      await wake(name);
      const snap = fake.snapshot;
      if (!snap) throw new Error('mock fake has no snapshot');
      const r = await snap(h(name), o.expirationMs === 0 ? null : o.expirationMs);
      // Vercel stops the sandbox taking a snapshot.
      await fake.hibernate(h(name), 'filesystem');
      return {
        snapshotId: r.snapshotRef,
        ...(r.expiresAt !== null ? { expiresAt: r.expiresAt } : {}),
      };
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
    policies,
    deadlines,
    faults,
  };
}
