// A mock `AgentCoreClientLike` (not a test file itself): AgentCore's session semantics (a
// session is ready or terminated; a stop ends it; a session on a mount sees the mount's files;
// the interpreter has one network mode; exceptions carry the SDK's class names) over the Wave 0
// fake provider's in-memory machine, so the contract kit can run real commands without a network.
// Every call is recorded.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { AgentCoreClientLike, AgentCoreConnection, AgentCoreStartOpts } from '../client-like';

export interface MockCall {
  method: string;
  args: unknown[];
}

/** Shaped like the SDK's exceptions: they set `name`, and `$metadata.httpStatusCode`. */
export class MockAgentCoreError extends Error {
  readonly $metadata: { httpStatusCode: number };
  constructor(name: string, message: string, status: number) {
    super(message);
    this.name = name;
    this.$metadata = { httpStatusCode: status };
  }
}

export interface MockAgentCore {
  factory: (conn: AgentCoreConnection) => AgentCoreClientLike;
  client: AgentCoreClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: AgentCoreConnection[];
  /** The network mode `getInterpreter` reports. */
  interpreter: { mode: 'SANDBOX' | 'PUBLIC' | 'VPC'; fail: boolean; malformed: boolean };
  faults: { malformedSession: boolean; malformedList: boolean; startThrottled: boolean };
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

export function createMockAgentCore(
  opts: { mount?: boolean; gitRemotes?: Record<string, FakeGitRemote> } = {},
): MockAgentCore {
  // Without a mount a session is lost when it ends (`none`); with one, its files stay and the
  // next session on the mount sees them under a new id (`filesystem` + `resumeIdentity: new`).
  const fake = createFakeSandboxProvider({
    mode: opts.mount ? 'filesystem' : 'none',
    resumeIdentity: 'new',
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const connections: AgentCoreConnection[] = [];
  const interpreter = {
    mode: 'SANDBOX' as 'SANDBOX' | 'PUBLIC' | 'VPC',
    fail: false,
    malformed: false,
  };
  const faults = { malformedSession: false, malformedList: false, startThrottled: false };
  const terminated = new Set<string>();
  const names = new Map<string, string>();
  const created = new Map<string, number>();
  let mountBox: string | undefined;
  let clock = 1_700_000_000_000;
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (id: string) =>
    new MockAgentCoreError('ResourceNotFoundException', `session ${id} not found`, 404);
  const state = (id: string) => fake.status(h(id));

  const info = (id: string, status: 'READY' | 'TERMINATED') =>
    faults.malformedSession
      ? { sessionId: id, status: 'EXPLODED' }
      : {
          sessionId: id,
          name: names.get(id),
          status,
          createdAt: new Date(created.get(id) ?? clock),
        };

  const client: AgentCoreClientLike = {
    async startSession(o: AgentCoreStartOpts) {
      log('startSession', o);
      if (faults.startThrottled) {
        throw new MockAgentCoreError('ThrottlingException', 'slow down', 429);
      }
      let id: string;
      if (o.mount && mountBox !== undefined && (await state(mountBox)) === 'hibernated') {
        // A new session on the mount: the files come back, the id is new.
        const r = await fake.restore(h(mountBox), SPEC);
        terminated.add(mountBox);
        id = r.handle.providerId;
      } else {
        id = (await fake.create({ ...SPEC, tags: { name: o.name } })).providerId;
      }
      if (o.mount) mountBox = id;
      names.set(id, o.name);
      clock += 1000;
      created.set(id, clock);
      return {
        sessionId: id,
        codeInterpreterIdentifier: 'aws.codeinterpreter.v1',
        createdAt: new Date(clock),
      };
    },
    async stopSession(id) {
      log('stopSession', id);
      const s = await state(id);
      if (s === 'gone') {
        if (terminated.has(id)) return;
        throw notFound(id);
      }
      if (id === mountBox && opts.mount) await fake.hibernate(h(id), 'filesystem');
      else await fake.destroy(h(id));
      terminated.add(id);
    },
    async getSession(id) {
      log('getSession', id);
      const s = await state(id);
      if (s === 'running') return info(id, 'READY');
      if (s === 'hibernated' || terminated.has(id)) return info(id, 'TERMINATED');
      throw notFound(id);
    },
    async listSessions(status) {
      log('listSessions', status);
      if (faults.malformedList) return [{ nope: true }];
      const out: unknown[] = [];
      for (const b of await fake.list({})) {
        const id = b.handle.providerId;
        const ready = b.state === 'running';
        if ((status === 'READY') === ready) out.push(info(id, ready ? 'READY' : 'TERMINATED'));
      }
      out.push({
        sessionId: 'foreign-1',
        name: 'someone-elses-session',
        status: 'READY',
        createdAt: new Date(clock),
      });
      return out.filter((x) =>
        status === 'READY' ? true : (x as { sessionId: string }).sessionId !== 'foreign-1',
      );
    },
    async run(id, cmd, o) {
      log('run', id, cmd, o);
      if ((await state(id)) !== 'running') throw notFound(id);
      let exitCode = -1;
      for await (const c of fake.exec(h(id), cmd, { env: o.env, cwd: o.cwd })) {
        if (c.stream === 'stdout') o.onStdout(c.data);
        else if (c.stream === 'stderr') o.onStderr(c.data);
        else if (c.stream === 'exit') exitCode = c.code;
      }
      return { exitCode };
    },
    async readFile(id, path) {
      log('readFile', id, path);
      if ((await state(id)) !== 'running') throw notFound(id);
      try {
        const data = await fake.readFile(h(id), path);
        return { content: [{ type: 'resource', resource: { type: 'blob', blob: data } }] };
      } catch {
        return {
          isError: true,
          content: [{ type: 'text', text: `${path}: No such file or directory` }],
        };
      }
    },
    async writeFile(id, path, data) {
      log('writeFile', id, path);
      if ((await state(id)) !== 'running') throw notFound(id);
      await fake.writeFile(h(id), path, data);
      return { content: [{ type: 'text', text: `Successfully wrote ${path}` }] };
    },
    async getInterpreter() {
      log('getInterpreter');
      if (interpreter.fail)
        throw new MockAgentCoreError('ResourceNotFoundException', 'no such interpreter', 404);
      if (interpreter.malformed) return { networkConfiguration: { networkMode: 'WIDE_OPEN' } };
      return { networkConfiguration: { networkMode: interpreter.mode } };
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
    interpreter,
    faults,
  };
}
