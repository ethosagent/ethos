// The Wave 0 fake sandbox provider (plan 08 S5): a deterministic in-memory
// machine with a filesystem, a process table and a tiny shell. It never
// spawns a process and never touches the host filesystem; `persist` writes
// its remote state through an injected `Storage` under
// `<dataDir>/sandbox-fake/` so a restart drill works. The no-host guarantee
// is pinned by the scan in `__tests__/fake-provider.test.ts`.

import { posix } from 'node:path';
import {
  type CredentialProxyRule,
  type EgressPlan,
  type ExecChunk,
  type HibernateMode,
  type ProviderExecOpts,
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
  type Storage,
} from '@ethosagent/types';
import { SANDBOX_WORKSPACE_ROOT } from '../workspace-root';
import { FakeFs, type FakeFsJson } from './fs';
import type { FakeGitRemote, GitWorld } from './git';
import { type FakeProcess, runShell } from './interpreter';
import type { FakeUpstreamRequest } from './net';

export interface FakeSandboxOptions {
  /** The best hibernate mode this fake can perform. */
  mode: 'memory' | 'filesystem' | 'none';
  /** Registered name; `fake` by default. */
  name?: string;
  egress?: SandboxCapabilities['egress'];
  /** Supports `snapshot()` and `fromSnapshot` (O7 seeding). */
  snapshot?: boolean;
  /** The reported `capabilities.snapshotTtlMs`; `snapshot(h, ttl)` still honours the ttl it is given. */
  snapshotTtlMs?: number | null;
  /** The reported `capabilities.idleBackstop` (T6 checkpoints need `terminate`); default `none`. */
  idleBackstop?: SandboxCapabilities['idleBackstop'];
  /** Implement `deleteSnapshot` (the optional port method); absent by default. */
  deleteSnapshot?: boolean;
  resumeIdentity?: 'same' | 'new';
  stdin?: boolean;
  regions?: SandboxCapabilities['regions'];
  faults?: {
    /** Refuse this many hibernates with a retryable `busy`. */
    hibernateBusy?: number;
    /** Every restore fails with `snapshot_expired`. */
    snapshotExpired?: boolean;
    /** Delay each `snapshot()` by this many ms. */
    slowSnapshotMs?: number;
    /** Every `snapshot()` fails with a retryable `unavailable`. */
    snapshotFails?: boolean;
    /** Negative control: `bindCredentialProxy` also puts each value into the box's env. */
    proxyLeaksEnv?: boolean;
    /** Negative control: the proxy adds every rule's header to every allowed host. */
    proxyIgnoresHosts?: boolean;
    /** Negative control: `restore` keeps the box's old egress plan instead of the restore spec's. */
    restoreKeepsEgress?: boolean;
    /** Negative control: `deleteSnapshot` resolves but deletes nothing. */
    deleteSnapshotNoop?: boolean;
  };
  /**
   * Declare `credentialProxy` and implement `bindCredentialProxy` (plan 08 Task 4.3). The rules
   * live on the provider's box record only: never in the box's env, files or persisted state.
   */
  credentialProxy?: boolean;
  /** Sees every request the fake `curl` makes (installs `curl`; implied by `credentialProxy`). */
  upstream?: (req: FakeUpstreamRequest) => void;
  clock?: () => number;
  /** Persist remote state through Storage at `<dataDir>/sandbox-fake/state.json`. */
  persist?: { storage: Storage; dataDir: string };
  /** Remote repositories the simulated `git` can reach, keyed by URL without userinfo. */
  gitRemotes?: Record<string, FakeGitRemote>;
}

export interface FakeCall {
  method: string;
  args: unknown[];
}

interface Box {
  id: string;
  tags: Record<string, string>;
  createdAt: number;
  state: 'running' | 'hibernated';
  fs: FakeFs;
  procs: FakeProcess[];
  snapshotMode: HibernateMode | null;
  /** The box's egress plan, from its create or restore spec (the fake `curl` enforces it). */
  egress?: EgressPlan;
}

interface Snapshot {
  fs: FakeFs;
  expiresAt: number | null;
}

interface StateJson {
  next: number;
  boxes: Array<Omit<Box, 'fs'> & { fs: FakeFsJson }>;
  snapshots: Array<{ ref: string; fs: FakeFsJson; expiresAt: number | null }>;
}

export interface FakeSandboxProvider extends SandboxProvider {
  /** Every port call, in order, with cloned arguments. */
  readonly calls: FakeCall[];
  readonly control: {
    /** The box disappears on the provider side (a vendor-side terminate). */
    vanish(providerId: string): void;
    /** The idle backstop terminated the box: the box is gone, its snapshots are kept. */
    terminateBox(providerId: string): void;
    /** Ids of snapshots that still exist. */
    snapshotRefs(): string[];
    /** Ids of boxes that still exist. */
    boxIds(): string[];
    /** Point a remote branch at a new commit with these files. */
    setRemoteCommit(url: string, branch: string, sha: string, files: Record<string, string>): void;
  };
}

const WORKSPACE = SANDBOX_WORKSPACE_ROOT;

const gone = (id: string) => new SandboxProviderError('not_found', false, `fake box ${id} is gone`);

function cloneArg(v: unknown): unknown {
  if (v === undefined) return undefined;
  if (v instanceof AbortSignal) return '[signal]';
  // JSON, not structuredClone: a spec may arrive wrapped in the contract kit's Proxy.
  return JSON.parse(JSON.stringify(v));
}

export function createFakeSandboxProvider(opts: FakeSandboxOptions): FakeSandboxProvider {
  const clock = opts.clock ?? Date.now;
  const boxes = new Map<string, Box>();
  const snapshots = new Map<string, Snapshot>();
  const world: GitWorld = { remotes: new Map() };
  for (const [url, r] of Object.entries(opts.gitRemotes ?? {})) {
    const commits: Record<string, Record<string, string>> = { ...(r.commits ?? {}) };
    for (const sha of Object.values(r.branches)) commits[sha] ??= { ...(r.files ?? {}) };
    world.remotes.set(url, { ...r, branches: { ...r.branches }, commits });
  }
  let next = 1;
  let busyLeft = opts.faults?.hibernateBusy ?? 0;
  const calls: FakeCall[] = [];
  // Provider-side, in memory only (never in `save()`): bound rules and the negative control's env.
  const proxyRules = new Map<string, readonly CredentialProxyRule[]>();
  const leakedEnv = new Map<string, Record<string, string>>();
  const hasNet = opts.credentialProxy === true || opts.upstream !== undefined;
  const statePath = opts.persist
    ? posix.join(opts.persist.dataDir, 'sandbox-fake', 'state.json')
    : null;

  let loaded: Promise<void> | null = null;
  const ready = () => {
    loaded ??= (async () => {
      if (!opts.persist || !statePath) return;
      const text = await opts.persist.storage.read(statePath);
      if (text === null) return;
      const json = JSON.parse(text) as StateJson;
      next = json.next;
      for (const b of json.boxes) boxes.set(b.id, { ...b, fs: FakeFs.fromJSON(b.fs) });
      for (const s of json.snapshots) {
        snapshots.set(s.ref, { fs: FakeFs.fromJSON(s.fs), expiresAt: s.expiresAt });
      }
    })();
    return loaded;
  };
  const save = async () => {
    if (!opts.persist || !statePath) return;
    const json: StateJson = {
      next,
      boxes: [...boxes.values()].map((b) => ({ ...b, fs: b.fs.toJSON() })),
      snapshots: [...snapshots].map(([ref, s]) => ({
        ref,
        fs: s.fs.toJSON(),
        expiresAt: s.expiresAt,
      })),
    };
    await opts.persist.storage.mkdir(posix.dirname(statePath));
    await opts.persist.storage.writeAtomic(statePath, JSON.stringify(json));
  };
  const record = (method: string, ...args: unknown[]) => {
    calls.push({ method, args: args.map(cloneArg) });
  };
  const box = (h: SandboxHandle): Box => {
    const b = boxes.get(h.providerId);
    if (!b) throw gone(h.providerId);
    return b;
  };
  const running = (h: SandboxHandle): Box => {
    const b = box(h);
    if (b.state !== 'running') {
      throw new SandboxProviderError('unavailable', true, `fake box ${b.id} is hibernated`);
    }
    return b;
  };

  /** The unexpired snapshot a handle names, when its box is gone. */
  const keptSnapshot = (h: SandboxHandle): Snapshot | undefined => {
    const snap = h.snapshotRef === undefined ? undefined : snapshots.get(h.snapshotRef);
    return snap && (snap.expiresAt === null || snap.expiresAt > clock()) ? snap : undefined;
  };
  /** A box gone from the provider is rebuilt from the snapshot its handle names, or is `not_found`. */
  const fromKeptSnapshot = (h: SandboxHandle): Box => {
    const snap = keptSnapshot(h);
    if (!snap) throw gone(h.providerId);
    const id = `fake-${next++}`;
    const b: Box = {
      id,
      tags: {},
      createdAt: clock(),
      state: 'hibernated',
      fs: snap.fs.clone(),
      procs: [],
      snapshotMode: 'filesystem',
    };
    boxes.set(id, b);
    return b;
  };

  const capabilities: SandboxCapabilities = {
    provider: opts.name ?? 'fake',
    hibernate: opts.mode,
    resumeIdentity: opts.resumeIdentity ?? 'same',
    snapshotTtlMs: opts.snapshotTtlMs ?? null,
    snapshot: opts.snapshot ?? false,
    egress: opts.egress ?? 'cidr+domain',
    egressLive: false,
    stdin: opts.stdin ?? true,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: opts.regions ?? ['local'],
    selfHosted: true,
    maxSessionMs: null,
    idleBackstop: opts.idleBackstop ?? 'none',
    credentialProxy: opts.credentialProxy ?? false,
  };

  const provider: FakeSandboxProvider = {
    capabilities,
    calls,
    control: {
      vanish(id) {
        boxes.delete(id);
      },
      terminateBox(id) {
        boxes.delete(id);
        proxyRules.delete(id);
        leakedEnv.delete(id);
      },
      snapshotRefs: () => [...snapshots.keys()],
      boxIds: () => [...boxes.keys()],
      setRemoteCommit(url, branch, sha, files) {
        const r = world.remotes.get(url);
        if (!r) throw new Error(`fake: no remote ${url}`);
        r.branches[branch] = sha;
        r.commits = { ...(r.commits ?? {}), [sha]: { ...files } };
      },
    },

    async isAvailable() {
      record('isAvailable');
      return true;
    },

    async create(spec: SandboxSpec, signal?: AbortSignal) {
      await ready();
      record('create', spec, signal);
      let fs = new FakeFs();
      if (spec.fromSnapshot !== undefined) {
        const snap = snapshots.get(spec.fromSnapshot);
        if (!snap)
          throw new SandboxProviderError('not_found', false, `no snapshot ${spec.fromSnapshot}`);
        if (snap.expiresAt !== null && snap.expiresAt <= clock()) {
          throw new SandboxProviderError(
            'snapshot_expired',
            false,
            `snapshot ${spec.fromSnapshot} expired`,
          );
        }
        fs = snap.fs.clone();
      }
      fs.mkdirp(WORKSPACE);
      const id = `fake-${next++}`;
      boxes.set(id, {
        id,
        tags: { ...spec.tags },
        createdAt: clock(),
        state: 'running',
        fs,
        procs: [],
        snapshotMode: null,
        egress: spec.egress,
      });
      await save();
      return { providerId: id, ...(spec.region ? { region: spec.region } : {}) };
    },

    exec(h: SandboxHandle, cmd: string, o: ProviderExecOpts): AsyncIterable<ExecChunk> {
      record('exec', h, cmd, o);
      return (async function* () {
        await ready();
        if (o.stdin !== undefined && !capabilities.stdin) {
          throw new SandboxProviderError('unsupported', false, 'fake provider has stdin: false');
        }
        if (o.signal?.aborted) throw new SandboxProviderError('unknown', false, 'aborted');
        const b = running(h);
        const r = runShell(cmd, {
          fs: b.fs,
          env: { ...leakedEnv.get(b.id), ...o.env },
          cwd: o.cwd ? FakeFs.resolve(o.cwd, WORKSPACE) : WORKSPACE,
          ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
          procs: b.procs,
          nextPid: () => Math.max(100, nextPidOf(b)),
          git: world,
          ...(hasNet
            ? {
                net: {
                  egress: b.egress ?? { mode: 'block', honoured: true },
                  rules: proxyRules.get(b.id) ?? [],
                  ...(opts.faults?.proxyIgnoresHosts ? { ignoreHosts: true } : {}),
                  ...(opts.upstream ? { upstream: opts.upstream } : {}),
                },
              }
            : {}),
        });
        await save();
        if (r.stdout) yield { stream: 'stdout', data: r.stdout } as const;
        if (r.stderr) yield { stream: 'stderr', data: r.stderr } as const;
        yield { stream: 'exit', code: r.code } as const;
      })();
    },

    async hibernate(h, mode) {
      await ready();
      record('hibernate', h, mode);
      if (capabilities.hibernate === 'none') {
        throw new SandboxProviderError(
          'unsupported',
          false,
          'fake provider mode none cannot hibernate',
        );
      }
      const b = box(h);
      if (busyLeft > 0) {
        busyLeft--;
        throw new SandboxProviderError('busy', true, 'fake provider refused the pause (busy)');
      }
      const performed: HibernateMode =
        mode === 'memory' && capabilities.hibernate === 'memory' ? 'memory' : 'filesystem';
      if (performed === 'filesystem') b.procs.length = 0;
      // A hibernated box keeps no proxy binding: the restore path must bind again.
      proxyRules.delete(b.id);
      b.state = 'hibernated';
      b.snapshotMode = performed;
      await save();
      return { handle: { ...h }, performed };
    },

    async restore(h, spec) {
      await ready();
      record('restore', h, spec);
      const b = boxes.get(h.providerId) ?? fromKeptSnapshot(h);
      if (opts.faults?.snapshotExpired) {
        throw new SandboxProviderError(
          'snapshot_expired',
          false,
          `fake box ${b.id} snapshot expired`,
        );
      }
      b.state = 'running';
      if (!opts.faults?.restoreKeepsEgress) b.egress = spec.egress;
      const processesPreserved = b.snapshotMode === 'memory';
      let handle: SandboxHandle = { ...h, providerId: b.id };
      if (capabilities.resumeIdentity === 'new') {
        boxes.delete(b.id);
        b.id = `fake-${next++}`;
        boxes.set(b.id, b);
        handle = { ...h, providerId: b.id };
      }
      await save();
      return { handle, processesPreserved };
    },

    async destroy(h) {
      await ready();
      record('destroy', h);
      boxes.delete(h.providerId);
      proxyRules.delete(h.providerId);
      leakedEnv.delete(h.providerId);
      await save();
    },

    async status(h) {
      await ready();
      record('status', h);
      // Modal's semantics: a terminated box whose snapshot is kept is hibernated, not gone.
      return boxes.get(h.providerId)?.state ?? (keptSnapshot(h) ? 'hibernated' : 'gone');
    },

    async list(tags) {
      await ready();
      record('list', tags);
      return [...boxes.values()]
        .filter((b) => Object.entries(tags).every(([k, v]) => b.tags[k] === v))
        .map((b) => ({
          handle: { providerId: b.id },
          tags: { ...b.tags },
          state: b.state,
          createdAt: b.createdAt,
        }));
    },

    async readFile(h, path) {
      await ready();
      record('readFile', h, path);
      const data = running(h).fs.read(FakeFs.resolve(path, WORKSPACE));
      if (!data) throw new SandboxProviderError('not_found', false, `no file ${path}`);
      return new Uint8Array(data);
    },

    async writeFile(h, path, data) {
      await ready();
      record('writeFile', h, path);
      const b = running(h);
      const abs = FakeFs.resolve(path, WORKSPACE);
      b.fs.mkdirp(posix.dirname(abs));
      b.fs.write(abs, new Uint8Array(data));
      await save();
    },
  };

  if (opts.snapshot) {
    provider.snapshot = async (h, ttlMs) => {
      await ready();
      record('snapshot', h, ttlMs);
      const b = running(h);
      if (opts.faults?.snapshotFails) {
        throw new SandboxProviderError('unavailable', true, 'fake snapshot failed');
      }
      const delay = opts.faults?.slowSnapshotMs ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      const ref = `fake-snap-${next++}`;
      const expiresAt = ttlMs === null ? null : clock() + ttlMs;
      snapshots.set(ref, { fs: b.fs.clone(), expiresAt });
      await save();
      return { snapshotRef: ref, expiresAt };
    };
  }

  if (opts.deleteSnapshot) {
    provider.deleteSnapshot = async (ref) => {
      await ready();
      record('deleteSnapshot', ref);
      if (!opts.faults?.deleteSnapshotNoop) snapshots.delete(ref);
      await save();
    };
  }

  if (opts.credentialProxy) {
    provider.bindCredentialProxy = async (h, egress, rules) => {
      await ready();
      // Recorded without values: the call log is test-visible.
      const shown = rules.map((r) => ({ ...r, value: `[${r.value.length} chars]` }));
      record('bindCredentialProxy', h, egress, shown);
      const b = running(h);
      b.egress = egress;
      proxyRules.set(
        b.id,
        rules.map((r) => ({ ...r, hosts: [...r.hosts] })),
      );
      if (opts.faults?.proxyLeaksEnv) {
        leakedEnv.set(b.id, Object.fromEntries(rules.map((r) => [r.name, r.value])));
      }
    };
  }

  return provider;
}

function nextPidOf(b: Box): number {
  return b.procs.reduce((m, p) => Math.max(m, p.pid), 0) + 1;
}
