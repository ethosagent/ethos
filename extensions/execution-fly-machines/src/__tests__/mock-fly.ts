// A mock `FlyClientLike` (not a test file itself): Fly's semantics (suspend vs stop, a cold boot
// that changes the boot id, a lease that 409s, a stopped box that refuses exec with 412) over the
// Wave 0 fake provider's in-memory machine, so the contract kit can run real commands offline.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { FlyClientLike, FlyConnection } from '../client-like';
import { FlyApiError } from '../map';

export interface MockCall {
  method: string;
  args: unknown[];
}

export interface MockFly {
  factory: (conn: FlyConnection) => FlyClientLike;
  client: FlyClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: FlyConnection[];
  volumes: Map<string, { name: string; attached: string | null }>;
  faults: {
    /** `suspend` answers 500 and leaves the machine running. */
    suspendFails: boolean;
    /** A start from `suspended` cold-boots (new boot id) as Fly may do. */
    coldBoot: boolean;
    /** Someone else holds the lease. */
    leaseHeld: boolean;
    /** `list` ignores the metadata query. */
    listIgnoresQuery: boolean;
    malformedMachine: boolean;
  };
}

const h = (id: string): SandboxHandle => ({ providerId: id });
const SPEC: SandboxSpec = {
  workspaceKey: 'mock',
  template: 'default',
  cpu: 1,
  memoryMb: 1024,
  egress: { mode: 'open', honoured: true },
  tags: {},
  backstopIdleMs: 300_000,
};

export function createMockFly(opts: { gitRemotes?: Record<string, FakeGitRemote> } = {}): MockFly {
  const fake = createFakeSandboxProvider({
    mode: 'memory',
    snapshot: false,
    egress: 'none',
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const connections: FlyConnection[] = [];
  const volumes = new Map<string, { name: string; attached: string | null }>();
  const faults = {
    suspendFails: false,
    coldBoot: false,
    leaseHeld: false,
    listIgnoresQuery: false,
    malformedMachine: false,
  };
  const how = new Map<string, 'suspended' | 'stopped'>();
  const meta = new Map<string, Record<string, string>>();
  const mem = new Map<string, number>();
  const mounts = new Map<string, string>();
  const boot = new Map<string, number>();
  let n = 0;
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (what: string) => new FlyApiError(404, `${what} not found`);
  const stateOf = async (id: string): Promise<string> => {
    const s = await fake.status(h(id));
    if (s === 'gone') throw notFound(`machine ${id}`);
    return s === 'running' ? 'started' : (how.get(id) ?? 'stopped');
  };
  const machine = async (id: string) => {
    const state = await stateOf(id);
    if (faults.malformedMachine) return { id, state: 42 };
    const box = (await fake.list({})).find((b) => b.handle.providerId === id);
    return {
      id,
      name: `ethos-${id}`,
      state,
      region: 'iad',
      instance_id: `inst-${id}`,
      created_at: new Date(box?.createdAt ?? 0).toISOString(),
      config: {
        metadata: { ...(box?.tags ?? {}), ...(meta.get(id) ?? {}) },
        guest: { memory_mb: mem.get(id) ?? 1024 },
        mounts: [{ volume: mounts.get(id) ?? 'vol_none' }],
      },
    };
  };

  const client: FlyClientLike = {
    async createVolume(req) {
      log('createVolume', req);
      const id = `vol_${++n}`;
      volumes.set(id, { name: req.name, attached: null });
      return { id, name: req.name, region: req.region ?? 'iad', attached_machine_id: null };
    },
    async deleteVolume(id) {
      log('deleteVolume', id);
      if (!volumes.delete(id)) throw notFound(`volume ${id}`);
    },
    async listVolumes() {
      log('listVolumes');
      return [...volumes].map(([id, v]) => ({ id, name: v.name, attached_machine_id: v.attached }));
    },
    async createMachine(req) {
      log('createMachine', req);
      const vol = volumes.get(req.config.mounts[0]?.volume ?? '');
      if (!vol) throw new FlyApiError(400, 'unknown volume');
      const handle = await fake.create({ ...SPEC, tags: { ...req.config.metadata } });
      const id = handle.providerId;
      mounts.set(id, req.config.mounts[0]?.volume ?? '');
      vol.attached = id;
      mem.set(id, req.config.guest.memory_mb);
      boot.set(id, 1);
      return machine(id);
    },
    async getMachine(id) {
      log('getMachine', id);
      return machine(id);
    },
    async listMachines(q) {
      log('listMachines', q);
      const out: unknown[] = [];
      for (const b of await fake.list(faults.listIgnoresQuery ? {} : q.metadata)) {
        out.push(await machine(b.handle.providerId));
      }
      return out;
    },
    async startMachine(id, nonce) {
      log('startMachine', id, nonce);
      const s = await stateOf(id);
      if (s === 'started') return;
      await fake.restore(h(id), SPEC);
      if (s === 'stopped' || faults.coldBoot) boot.set(id, (boot.get(id) ?? 1) + 1);
      how.delete(id);
    },
    async stopMachine(id, nonce) {
      log('stopMachine', id, nonce);
      if ((await stateOf(id)) === 'started') await fake.hibernate(h(id), 'filesystem');
      how.set(id, 'stopped');
    },
    async suspendMachine(id, nonce) {
      log('suspendMachine', id, nonce);
      if (faults.suspendFails) throw new FlyApiError(500, 'suspend failed');
      await stateOf(id);
      await fake.hibernate(h(id), 'memory');
      how.set(id, 'suspended');
    },
    async waitMachine(id, o) {
      log('waitMachine', id, o);
      if (o.state === 'destroyed') return;
      await stateOf(id);
    },
    async deleteMachine(id, o) {
      log('deleteMachine', id, o);
      await stateOf(id);
      await fake.destroy(h(id));
      const v = volumes.get(mounts.get(id) ?? '');
      if (v) v.attached = null;
    },
    async setMetadata(id, key, value, nonce) {
      log('setMetadata', id, key, value, nonce);
      await stateOf(id);
      meta.set(id, { ...(meta.get(id) ?? {}), [key]: value });
    },
    async acquireLease(id, o) {
      log('acquireLease', id, o);
      await stateOf(id);
      if (faults.leaseHeld) throw new FlyApiError(409, 'Someone else holds a lease on the Machine');
      return { status: 'success', data: { nonce: `nonce-${++n}`, expires_at: 0 } };
    },
    async releaseLease(id, nonce) {
      log('releaseLease', id, nonce);
    },
    async exec(id, req) {
      log('exec', id, req);
      if ((await stateOf(id)) !== 'started') throw new FlyApiError(412, 'machine not running');
      let stdout = '';
      let stderr = '';
      let code = -1;
      for await (const c of fake.exec(h(id), req.cmd, {
        env: req.env,
        cwd: req.cwd,
        ...(req.stdin !== undefined ? { stdin: req.stdin } : {}),
      })) {
        if (c.stream === 'stdout') stdout += c.data;
        else if (c.stream === 'stderr') stderr += c.data;
        else if (c.stream === 'exit') code = c.code;
      }
      return { stdout, stderr, exit_code: code, exit_signal: 0 };
    },
    async readFile(id, path) {
      log('readFile', id, path);
      try {
        return await fake.readFile(h(id), path);
      } catch {
        throw notFound(path);
      }
    },
    async writeFile(id, path, data) {
      log('writeFile', id, path);
      await fake.writeFile(h(id), path, data);
    },
    async bootId(id) {
      log('bootId', id);
      if ((await stateOf(id)) !== 'started') return null;
      return `boot-${boot.get(id) ?? 1}`;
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
    volumes,
    faults,
  };
}
