// A mock `ModalClientLike` (not a test file itself): Modal's semantics — filesystem
// snapshots as images, terminate-ends-the-box, create-from-image, tag listing, gone-image
// errors named like the SDK's — over the Wave 0 fake provider's in-memory machine, so the
// contract kit can run real commands without a network. Every call is recorded.
import {
  createFakeSandboxProvider,
  type FakeGitRemote,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import type { SandboxHandle, SandboxSpec } from '@ethosagent/types';
import type { ModalClientLike, ModalConnection } from '../client-like';

export interface MockCall {
  method: string;
  args: unknown[];
}

/** Shaped like the SDK's errors: they set `name` (and a raw gRPC error also a numeric `code`). */
export class MockModalError extends Error {
  readonly code: number | undefined;
  constructor(name: string, message: string, code?: number) {
    super(message);
    this.name = name;
    this.code = code;
  }
}

export interface MockModal {
  factory: (conn: ModalConnection) => ModalClientLike;
  client: ModalClientLike;
  fake: FakeSandboxProvider;
  calls: MockCall[];
  connections: ModalConnection[];
  /** Images that no longer exist (deleted or expired). */
  goneImages: Set<string>;
  faults: {
    /** `terminate` of an already-ended box throws a ConflictError instead of succeeding. */
    terminateConflicts: boolean;
    /** `poll` of an unknown box throws NotFoundError instead of returning an exit code. */
    pollThrowsNotFound: boolean;
    /** `terminate` of a live box fails once (a transient 14/UNAVAILABLE). */
    terminateFails: number;
    malformedPoll: boolean;
    malformedList: boolean;
    /** `list` ignores the tag query (a server that drops the filter). */
    listIgnoresQuery: boolean;
    /** `deleteImage` fails this many times with a server error (not a not-found). */
    deleteImageFails: number;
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

export function createMockModal(
  opts: { gitRemotes?: Record<string, FakeGitRemote> } = {},
): MockModal {
  const fake = createFakeSandboxProvider({
    mode: 'filesystem',
    snapshot: true,
    egress: 'cidr+domain',
    resumeIdentity: 'new',
    ...(opts.gitRemotes ? { gitRemotes: opts.gitRemotes } : {}),
  });
  const calls: MockCall[] = [];
  const connections: ModalConnection[] = [];
  const goneImages = new Set<string>();
  const faults = {
    terminateConflicts: false,
    pollThrowsNotFound: false,
    terminateFails: 0,
    malformedPoll: false,
    malformedList: false,
    listIgnoresQuery: false,
    deleteImageFails: 0,
  };
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const notFound = (what: string) => new MockModalError('NotFoundError', `${what} not found`, 5);
  const state = (id: string) => fake.status(h(id));
  const live = async (id: string) => {
    if ((await state(id)) !== 'running') throw notFound(`sandbox ${id}`);
  };

  const client: ModalClientLike = {
    async create(o) {
      log('create', o);
      let fromSnapshot: string | undefined;
      if ('imageId' in o.image) {
        if (goneImages.has(o.image.imageId) || !o.image.imageId.startsWith('fake-snap-')) {
          return { imageGone: o.image.imageId };
        }
        fromSnapshot = o.image.imageId;
      }
      const handle = await fake.create({
        ...SPEC,
        tags: { ...(o.tags ?? {}) },
        ...(fromSnapshot ? { fromSnapshot } : {}),
      });
      return { sandboxId: handle.providerId };
    },
    async run(id, argv, o) {
      log('run', id, argv, o);
      await live(id);
      let exitCode = -1;
      for await (const c of fake.exec(h(id), argv[2] ?? '', {
        env: o.env,
        ...(o.workdir !== undefined ? { cwd: o.workdir } : {}),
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
      await live(id);
      try {
        return await fake.readFile(h(id), path);
      } catch {
        throw new MockModalError('SandboxFilesystemNotFoundError', `${path} not found`);
      }
    },
    async writeFile(id, path, data) {
      log('writeFile', id, path);
      await live(id);
      await fake.writeFile(h(id), path, data);
    },
    async snapshotFilesystem(id, o) {
      log('snapshotFilesystem', id, o);
      await live(id);
      const snap = fake.snapshot;
      if (!snap) throw new Error('mock fake has no snapshot');
      const r = await snap(h(id), null);
      return { imageId: r.snapshotRef };
    },
    async terminate(id) {
      log('terminate', id);
      const s = await state(id);
      if (s === 'gone') {
        if (faults.terminateConflicts) {
          throw new MockModalError('ConflictError', `${id} already finished`);
        }
        return;
      }
      if (faults.terminateFails > 0) {
        faults.terminateFails--;
        throw new MockModalError('ClientError', 'unavailable', 14);
      }
      await fake.destroy(h(id));
    },
    async poll(id) {
      log('poll', id);
      if (faults.malformedPoll) return 'exploded';
      if ((await state(id)) === 'gone') {
        if (faults.pollThrowsNotFound) throw notFound(`sandbox ${id}`);
        return 0;
      }
      return null;
    },
    async list(tags) {
      log('list', tags);
      if (faults.malformedList) return [{ sandboxId: 7 }];
      const boxes = await fake.list(faults.listIgnoresQuery ? {} : tags);
      return boxes
        .filter((b) => b.state === 'running')
        .map((b) => ({ sandboxId: b.handle.providerId, tags: b.tags }));
    },
    async imageExists(imageId) {
      log('imageExists', imageId);
      if (goneImages.has(imageId) || !imageId.startsWith('fake-snap-')) {
        throw notFound(`image ${imageId}`);
      }
    },
    async deleteImage(imageId) {
      log('deleteImage', imageId);
      if (faults.deleteImageFails > 0) {
        faults.deleteImageFails--;
        throw new MockModalError('InternalFailure', 'image delete failed (500)');
      }
      if (goneImages.has(imageId)) throw notFound(`image ${imageId}`);
      goneImages.add(imageId);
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
    goneImages,
    faults,
  };
}
