// @ethosagent/execution-sandbox/conformance — the sandbox provider contract
// kit (plan 08 S6). One case per contract rule, run against a provider
// directly and, for the lifecycle cases, through a real
// `SandboxLifecycleManager` over a memory ledger. Plugin authors take this
// package as a devDependency and call `runSandboxProviderConformance` from a
// test file; each case is a named vitest `it`, so a failure names the case.
//
// `sandboxProviderConformanceCases` returns the same cases as plain
// functions, so a negative control can assert that a case FAILS for a broken
// provider (`__tests__/conformance-negative.test.ts`). That is what proves a
// case can catch the bug it names.
//
// This file and src/manager.ts are the only callers of provider lifecycle
// methods (`__tests__/single-owner.test.ts`); the kit calls them directly
// because exercising them is its job.

import { randomUUID } from 'node:crypto';
import {
  type ExecChunk,
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import { describe, it } from 'vitest';
import { closeoutCases } from './conformance-closeout';
import { type ConformanceProxyOptions, proxySecretNeverInside } from './conformance-proxy';
import { egressPlan, isCidr, overlapsMetadataFloor } from './egress';
import { SandboxWorkspaceLostError } from './errors';
import { SandboxLifecycleManager, type SandboxManagerOptions } from './manager';
import { createMemoryLedger } from './memory-ledger';
import { SandboxOrphanReaper } from './orphan-reaper';
import { createSeedEngine, type ResolveRemoteRef, type SeedCommands } from './seed';

export interface ConformanceSeedFixture {
  url: string;
  ref: string;
  /** A clone token; enables `seed-no-credential-persists`. */
  token?: string;
  /** Host-side ref resolution for this remote. */
  resolveRemoteRef: ResolveRemoteRef;
  /** Move the remote ref to a new commit (on this provider's remote) and return it. */
  advance(provider: SandboxProvider): Promise<string> | string;
  /** Seeder overrides; only negative controls set this. */
  commands?: Partial<SeedCommands>;
}

export interface ConformanceOptions {
  /** Run the network cases against a real provider. */
  live: boolean;
  /** A fresh seed fixture per case; enables the `seed-*` cases. */
  seed?: () => ConformanceSeedFixture;
  /** What each box is created with; defaults suit the fake. */
  spec?: Partial<SandboxManagerOptions['spec']>;
  /** Hosts for the live egress cases. */
  egressProbe?: { blockedUrl: string; allowedHost: string; allowedUrl: string };
  /** Hosts with an echo endpoint for `proxy-secret-never-inside`; required when `live`. */
  proxy?: ConformanceProxyOptions;
  /** The provider has the fake's `curl`; enables `restore-applies-changed-egress` when not `live`. */
  fakeNetwork?: boolean;
}

// The ledger contract suite is a vitest kit like this file, so it ships from this
// entry, not `./testing`, which wiring bundles into the CLI.
export { ledgerPortSuite } from './ledger-port-suite';
export type { ConformanceProxyOptions };

export interface ConformanceCase {
  name: string;
  /** False when the provider's capabilities (or the options) make the case inapplicable. */
  when(capabilities: SandboxCapabilities, provider?: SandboxProvider): boolean;
  run(): Promise<void>;
}

export class SandboxConformanceError extends Error {
  constructor(caseName: string, message: string) {
    super(`[${caseName}] ${message}`);
    this.name = 'SandboxConformanceError';
  }
}

const FORBIDDEN_SPEC_KEYS = ['env', 'envs', 'envVars', 'secrets'];
const SECRET = `ethos-conformance-secret-${'x'.repeat(8)}`;

interface Call {
  method: string;
  args: unknown[];
}

interface Recorded {
  provider: SandboxProvider;
  calls: Call[];
  forbiddenReads: string[];
  created: SandboxHandle[];
}

/** Wrap a provider so every call is recorded and any read of a secret-ish spec key is caught. */
function record(inner: SandboxProvider): Recorded {
  const calls: Call[] = [];
  const forbiddenReads: string[] = [];
  const created: SandboxHandle[] = [];
  const watch = (spec: SandboxSpec): SandboxSpec =>
    new Proxy(spec, {
      get(t, p, r) {
        if (typeof p === 'string' && FORBIDDEN_SPEC_KEYS.includes(p)) forbiddenReads.push(p);
        return Reflect.get(t, p, r);
      },
      has(t, p) {
        if (typeof p === 'string' && FORBIDDEN_SPEC_KEYS.includes(p)) forbiddenReads.push(p);
        return Reflect.has(t, p);
      },
    });
  const log = (method: string, ...args: unknown[]) => calls.push({ method, args });
  const provider: SandboxProvider = {
    capabilities: inner.capabilities,
    isAvailable: () => inner.isAvailable(),
    async create(spec, signal) {
      log('create', spec);
      const h = await inner.create(watch(spec), signal);
      created.push(h);
      return h;
    },
    exec(h, cmd, o) {
      log('exec', h, cmd, o);
      return inner.exec(h, cmd, o);
    },
    hibernate(h, mode) {
      log('hibernate', h, mode);
      return inner.hibernate(h, mode);
    },
    async restore(h, spec) {
      log('restore', h, spec);
      const res = await inner.restore(h, watch(spec));
      created.push(res.handle);
      return res;
    },
    destroy(h) {
      log('destroy', h);
      return inner.destroy(h);
    },
    status: (h) => inner.status(h),
    list: (tags) => inner.list(tags),
    readFile: (h, p) => inner.readFile(h, p),
    writeFile: (h, p, d) => inner.writeFile(h, p, d),
  };
  if (inner.touch) provider.touch = (h, ms) => inner.touch?.(h, ms) ?? Promise.resolve();
  if (inner.snapshot) {
    const snap = inner.snapshot.bind(inner);
    provider.snapshot = (h, ttl) => {
      log('snapshot', h, ttl);
      return snap(h, ttl);
    };
  }
  return { provider, calls, forbiddenReads, created };
}

async function drain(
  chunks: AsyncIterable<ExecChunk>,
): Promise<{ stdout: string; code: number | null; last: ExecChunk | undefined }> {
  let stdout = '';
  let last: ExecChunk | undefined;
  for await (const c of chunks) {
    last = c;
    if (c.stream === 'stdout') stdout += c.data;
  }
  return { stdout, code: last?.stream === 'exit' ? last.code : null, last };
}

export function sandboxProviderConformanceCases(
  makeProvider: () => SandboxProvider | Promise<SandboxProvider>,
  opts: ConformanceOptions,
): ConformanceCase[] {
  const spec = {
    template: 'base',
    cpu: 1,
    memoryMb: 1024,
    egress: { mode: 'block' as const, honoured: true },
    backstopIdleMs: 600_000,
    ...opts.spec,
  };

  const boxSpec = (deployment: string, workspace: string = randomUUID()): SandboxSpec => ({
    workspaceKey: `session:conformance-${workspace}`,
    template: spec.template,
    cpu: spec.cpu,
    memoryMb: spec.memoryMb,
    egress: spec.egress,
    tags: { 'ethos.deployment': deployment, 'ethos.workspace': workspace },
    backstopIdleMs: spec.backstopIdleMs,
  });

  /** Run `body` with a recorded provider; destroy every box it created afterwards. */
  const withProvider =
    (name: string, body: (r: Recorded, fail: (msg: string) => never) => Promise<void>) =>
    async () => {
      const r = record(await makeProvider());
      const fail = (msg: string): never => {
        throw new SandboxConformanceError(name, msg);
      };
      try {
        await body(r, fail);
      } finally {
        for (const h of r.created) {
          await r.provider.destroy(h).catch(() => {
            // Cleanup is best effort; the case's own result is what counts.
          });
        }
      }
    };

  const managerOver = (r: Recorded, extra: Partial<SandboxManagerOptions> = {}) =>
    new SandboxLifecycleManager({
      provider: r.provider,
      ledger: createMemoryLedger(),
      spec,
      processHolder: 'process:conformance',
      ...extra,
    });

  const seeded = (r: Recorded, fixture: ConformanceSeedFixture, ledger = createMemoryLedger()) =>
    new SandboxLifecycleManager({
      provider: r.provider,
      ledger,
      spec,
      processHolder: 'process:conformance',
      seed: createSeedEngine({
        url: fixture.url,
        ref: fixture.ref,
        ...(fixture.token !== undefined ? { token: async () => fixture.token } : {}),
        resolveRemoteRef: fixture.resolveRemoteRef,
        ...(fixture.commands ? { commands: fixture.commands } : {}),
      }),
    });

  const execCmds = (r: Recorded) =>
    r.calls.filter((c) => c.method === 'exec').map((c) => String(c.args[1]));
  const creates = (r: Recorded) => r.calls.filter((c) => c.method === 'create');

  const cases: ConformanceCase[] = [
    {
      name: 'create-carries-no-secrets',
      when: () => true,
      run: withProvider('create-carries-no-secrets', async (r, fail) => {
        const m = managerOver(r);
        const key = `goal:conformance-${randomUUID()}`;
        const { chunks } = await m.exec(
          key,
          'echo ok',
          { env: { ETHOS_CONFORMANCE_SECRET: SECRET } },
          { secretBearing: true },
        );
        await drain(chunks);
        if (r.provider.capabilities.hibernate !== 'none') {
          await m.hibernate(key, 'conformance');
          await m.ensureRunning(key);
        }
        if (r.forbiddenReads.length > 0)
          fail(`the provider read spec.${r.forbiddenReads[0]} at create/restore`);
        for (const c of r.calls.filter((x) => x.method === 'create' || x.method === 'restore')) {
          const s = c.method === 'create' ? c.args[0] : c.args[1];
          const keys = Object.keys(s as object);
          const bad = keys.find((k) => FORBIDDEN_SPEC_KEYS.includes(k));
          if (bad) fail(`${c.method} received a spec with a ${bad} key`);
          if (JSON.stringify(s).includes(SECRET)) fail(`${c.method} received a bound secret value`);
        }
      }),
    },
    {
      name: 'exec-ends-with-exit-chunk',
      when: () => true,
      run: withProvider('exec-ends-with-exit-chunk', async (r, fail) => {
        const h = await r.provider.create(boxSpec(randomUUID()));
        const { last } = await drain(r.provider.exec(h, 'echo ok', { env: {} }));
        if (last?.stream !== 'exit' || typeof last.code !== 'number')
          fail('the last chunk is not { stream: "exit", code }');
      }),
    },
    {
      name: 'exec-env-is-per-call',
      when: () => true,
      run: withProvider('exec-env-is-per-call', async (r, fail) => {
        const h = await r.provider.create(boxSpec(randomUUID()));
        const one = await drain(
          r.provider.exec(h, 'echo "v=$ETHOS_KIT_VAR"', { env: { ETHOS_KIT_VAR: 'per-call-1' } }),
        );
        if (!one.stdout.includes('v=per-call-1'))
          fail('a var set for an exec is not visible to it');
        const two = await drain(r.provider.exec(h, 'echo "v=$ETHOS_KIT_VAR"', { env: {} }));
        if (two.stdout.includes('per-call-1')) fail('a var set in one exec leaked into the next');
      }),
    },
    {
      name: 'stdin-refused-when-unsupported',
      when: (c) => !c.stdin,
      run: withProvider('stdin-refused-when-unsupported', async (r, fail) => {
        const err = await managerOver(r)
          .exec('goal:conformance-stdin', 'cat', { env: {}, stdin: 'x' })
          .then(
            () => null,
            (e: unknown) => e,
          );
        if (!(err instanceof SandboxProviderError) || err.code !== 'unsupported')
          fail('stdin was not refused as unsupported');
        if (r.calls.length > 0)
          fail(`stdin was refused only after a provider call (${r.calls[0]?.method})`);
      }),
    },
    {
      name: 'hibernate-restore-keeps-files',
      when: (c) => c.hibernate !== 'none',
      run: withProvider('hibernate-restore-keeps-files', async (r, fail) => {
        const s = boxSpec(randomUUID());
        const h = await r.provider.create(s);
        await drain(r.provider.exec(h, 'echo kept > ethos-conformance.txt', { env: {} }));
        const hib = await r.provider.hibernate(h, 'filesystem');
        const res = await r.provider.restore(hib.handle, s);
        const out = await drain(
          r.provider.exec(res.handle, 'cat ethos-conformance.txt', { env: {} }),
        );
        if (!out.stdout.includes('kept'))
          fail('a file written before hibernate is missing after restore');
      }),
    },
    {
      name: 'memory-mode-keeps-process',
      when: (c) => c.hibernate === 'memory',
      run: withProvider('memory-mode-keeps-process', async (r, fail) => {
        const s = boxSpec(randomUUID());
        const h = await r.provider.create(s);
        await drain(r.provider.exec(h, 'sleep 9999 &', { env: {} }));
        const hib = await r.provider.hibernate(h, 'memory');
        if (hib.performed !== 'memory') fail(`a memory hibernate performed ${hib.performed}`);
        const res = await r.provider.restore(hib.handle, s);
        const ps = await drain(r.provider.exec(res.handle, 'ps', { env: {} }));
        if (!ps.stdout.includes('sleep 9999'))
          fail('a background process did not survive a memory hibernate');
      }),
    },
    {
      name: 'performed-mode-is-honest',
      when: (c) => c.hibernate !== 'none',
      run: withProvider('performed-mode-is-honest', async (r, fail) => {
        const best = r.provider.capabilities.hibernate;
        const s = boxSpec(randomUUID());
        const h = await r.provider.create(s);
        const fsHib = await r.provider.hibernate(h, 'filesystem');
        if (fsHib.performed !== 'filesystem')
          fail(`a filesystem hibernate performed ${fsHib.performed}`);
        const res = await r.provider.restore(fsHib.handle, s);
        const memHib = await r.provider.hibernate(res.handle, 'memory');
        if (best !== 'memory' && memHib.performed === 'memory') {
          fail(`performed memory although capabilities.hibernate is ${best}`);
        }
      }),
    },
    {
      name: 'resume-identity',
      when: (c) => c.hibernate !== 'none',
      run: withProvider('resume-identity', async (r, fail) => {
        const s = boxSpec(randomUUID());
        const h = await r.provider.create(s);
        const hib = await r.provider.hibernate(h, 'filesystem');
        const res = await r.provider.restore(hib.handle, s);
        const same = res.handle.providerId === h.providerId;
        if (r.provider.capabilities.resumeIdentity === 'same' && !same)
          fail('resumeIdentity is same but the id changed');
        if (r.provider.capabilities.resumeIdentity === 'new' && same)
          fail('resumeIdentity is new but the id did not change');
      }),
    },
    {
      name: 'hibernate-none-reports-lost',
      when: (c) => c.hibernate === 'none',
      run: withProvider('hibernate-none-reports-lost', async (r, fail) => {
        const ledger = createMemoryLedger();
        const key = `goal:conformance-${randomUUID()}`;
        const lost: string[] = [];
        const opts = {
          provider: r.provider,
          ledger,
          spec,
          processHolder: 'process:conformance',
          onLost: (k: string) => lost.push(k),
        };
        const h = await new SandboxLifecycleManager(opts).ensureRunning(key);
        await r.provider.destroy(h); // the box ends behind Ethos's back
        const before = creates(r).length;
        const err = await new SandboxLifecycleManager(opts).ensureRunning(key).then(
          () => null,
          (e: unknown) => e,
        );
        if (!(err instanceof SandboxWorkspaceLostError))
          fail('a goal key whose box is gone was not reported lost');
        if (creates(r).length !== before) fail('a lost goal workspace was recreated empty');
        if (lost.length !== 1) fail('onLost did not fire exactly once');
      }),
    },
    {
      name: 'egress-fail-safe',
      when: () => true,
      run: async () => {
        const c = (await makeProvider()).capabilities;
        const plan = egressPlan({ allow: ['github.com'] }, c);
        const hosts = c.egress === 'domain' || c.egress === 'cidr+domain';
        const ok = hosts
          ? plan.mode === 'allowHosts' && plan.honoured
          : plan.mode === 'block' && !plan.honoured;
        if (!ok)
          throw new SandboxConformanceError(
            'egress-fail-safe',
            `egress '${c.egress}' mapped a host allowlist to ${plan.mode}`,
          );
        if (egressPlan(undefined, c).mode !== 'block')
          throw new SandboxConformanceError('egress-fail-safe', 'no policy did not block');
      },
    },
    {
      // On E2B an allow entry beats a deny entry, so no plan may allow a CIDR overlapping the
      // metadata floor (`overlapsMetadataFloor`, src/egress.ts), from the personality or the ceiling.
      name: 'egress-floor-never-allowed',
      when: () => true,
      run: async () => {
        const c = (await makeProvider()).capabilities;
        for (const cidr of ['169.254.0.0/16', '0.0.0.0/0', '::/0', '100.64.0.0/10']) {
          for (const plan of [
            egressPlan({ allow: [cidr] }, c),
            egressPlan({ allow: ['*'] }, c, ['github.com', cidr]),
          ]) {
            const allowed = [...(plan.cidrs ?? []), ...(plan.hosts ?? [])];
            if (plan.mode !== 'block' || allowed.some((a) => isCidr(a) && overlapsMetadataFloor(a)))
              throw new SandboxConformanceError(
                'egress-floor-never-allowed',
                `an allow of ${cidr} mapped to ${plan.mode} [${allowed.join(', ')}]`,
              );
          }
        }
      },
    },
    {
      name: 'egress-block-blocks',
      when: (c) => opts.live && opts.egressProbe !== undefined && c.egress !== 'none',
      run: withProvider('egress-block-blocks', async (r, fail) => {
        const probe = opts.egressProbe;
        if (!probe) return;
        const h = await r.provider.create(boxSpec(randomUUID()));
        const out = await drain(
          r.provider.exec(h, `curl -sS -m 10 -o /dev/null ${probe.blockedUrl}`, { env: {} }),
        );
        if (out.code === 0) fail(`a blocked box reached ${probe.blockedUrl}`);
      }),
    },
    {
      name: 'egress-allow-host',
      when: (c) =>
        opts.live &&
        opts.egressProbe !== undefined &&
        (c.egress === 'domain' || c.egress === 'cidr+domain'),
      run: withProvider('egress-allow-host', async (r, fail) => {
        const probe = opts.egressProbe;
        if (!probe) return;
        const s = {
          ...boxSpec(randomUUID()),
          egress: egressPlan({ allow: [probe.allowedHost] }, r.provider.capabilities),
        };
        const h = await r.provider.create(s);
        const out = await drain(
          r.provider.exec(h, `curl -sS -m 10 -o /dev/null ${probe.allowedUrl}`, { env: {} }),
        );
        if (out.code !== 0) fail(`an allowed host ${probe.allowedHost} was not reachable`);
      }),
    },
    {
      name: 'list-by-tag-finds-own',
      when: () => true,
      run: withProvider('list-by-tag-finds-own', async (r, fail) => {
        const mine = randomUUID();
        const a = await r.provider.create(boxSpec(mine));
        const b = await r.provider.create(boxSpec(mine));
        await r.provider.create(boxSpec(randomUUID()));
        const found = (await r.provider.list({ 'ethos.deployment': mine }))
          .map((x) => x.handle.providerId)
          .sort();
        if (JSON.stringify(found) !== JSON.stringify([a.providerId, b.providerId].sort())) {
          fail(`list by deployment tag returned ${found.length} boxes, not exactly the own 2`);
        }
      }),
    },
    {
      name: 'tags-applied',
      when: () => true,
      run: withProvider('tags-applied', async (r, fail) => {
        const mine = randomUUID();
        const s = boxSpec(mine, 'tagged-workspace');
        await r.provider.create(s);
        const [box] = await r.provider.list({ 'ethos.deployment': mine });
        for (const [k, v] of Object.entries(s.tags)) {
          if (box?.tags[k] !== v) fail(`tag ${k} was not applied`);
        }
      }),
    },
    {
      name: 'destroy-idempotent',
      when: () => true,
      run: withProvider('destroy-idempotent', async (r, fail) => {
        const h = await r.provider.create(boxSpec(randomUUID()));
        await r.provider.destroy(h);
        await r.provider
          .destroy(h)
          .catch((e: unknown) => fail(`a second destroy threw: ${String(e)}`));
        if ((await r.provider.status(h)) !== 'gone') fail('status after destroy is not gone');
      }),
    },
    {
      name: 'orphan-reap-own-only',
      when: () => true,
      run: withProvider('orphan-reap-own-only', async (r, fail) => {
        const ledger = createMemoryLedger();
        const m = new SandboxLifecycleManager({
          provider: r.provider,
          ledger,
          spec,
          processHolder: 'process:conformance',
        });
        const managed = await m.ensureRunning(`goal:conformance-${randomUUID()}`);
        const stray = await r.provider.create(boxSpec(ledger.deploymentId()));
        const foreign = await r.provider.create(boxSpec(randomUUID()));
        await new SandboxOrphanReaper({ manager: m, graceMs: 0 }).sweep();
        if ((await r.provider.status(stray)) !== 'gone')
          fail('an own box with no ledger row was not destroyed');
        if ((await r.provider.status(foreign)) === 'gone')
          fail("another deployment's box was destroyed");
        if ((await r.provider.status(managed)) === 'gone')
          fail('a box with a ledger row was destroyed');
      }),
    },
  ];

  const seedCases: typeof cases = opts.seed
    ? [
        {
          name: 'seed-clone-then-capture',
          when: () => true,
          run: withProvider('seed-clone-then-capture', async (r, fail) => {
            const f = opts.seed?.() as ConformanceSeedFixture;
            await seeded(r, f).ensureRunning(`goal:conformance-${randomUUID()}`);
            if (!execCmds(r).some((c) => c.includes(' clone ') && c.includes('--depth')))
              fail('the first workspace did not shallow-clone');
            const c = r.provider.capabilities;
            const snap = r.calls.some((x) => x.method === 'snapshot');
            if (c.snapshot && c.hibernate !== 'none' && !snap)
              fail('no seed snapshot was captured');
          }),
        },
        {
          name: 'seed-reuse-same-commit',
          when: (c) => c.snapshot && c.hibernate !== 'none',
          run: withProvider('seed-reuse-same-commit', async (r, fail) => {
            const f = opts.seed?.() as ConformanceSeedFixture;
            const m = seeded(r, f);
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            const before = r.calls.length;
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            const later = r.calls.slice(before);
            const create = later.find((x) => x.method === 'create')?.args[0] as
              | SandboxSpec
              | undefined;
            if (!create?.fromSnapshot) fail('the second workspace did not start fromSnapshot');
            const cmds = later.filter((x) => x.method === 'exec').map((x) => String(x.args[1]));
            if (cmds.some((x) => x.includes(' clone '))) fail('the second workspace cloned again');
            if (
              !cmds.some((x) => x.includes(' fetch ') && x.includes('checkout --detach FETCH_HEAD'))
            ) {
              fail('the second workspace did not fetch and check out the ref');
            }
          }),
        },
        {
          name: 'seed-changed-commit-reclones',
          when: (c) => c.snapshot && c.hibernate !== 'none',
          run: withProvider('seed-changed-commit-reclones', async (r, fail) => {
            const f = opts.seed?.() as ConformanceSeedFixture;
            const m = seeded(r, f);
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            await f.advance(r.provider);
            const before = r.calls.length;
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            const later = r.calls.slice(before);
            const create = later.find((x) => x.method === 'create')?.args[0] as
              | SandboxSpec
              | undefined;
            if (create?.fromSnapshot) fail('a changed commit started from the old snapshot');
            if (!later.some((x) => x.method === 'exec' && String(x.args[1]).includes(' clone ')))
              fail('a changed commit did not clone');
          }),
        },
        {
          name: 'seed-no-snapshot-always-clones',
          when: (c) => !c.snapshot || c.hibernate === 'none',
          run: withProvider('seed-no-snapshot-always-clones', async (r, fail) => {
            const f = opts.seed?.() as ConformanceSeedFixture;
            const m = seeded(r, f);
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            await m.ensureRunning(`goal:conformance-${randomUUID()}`);
            if (execCmds(r).filter((c) => c.includes(' clone ')).length !== 2)
              fail('a provider without snapshots did not clone every time');
            if (r.calls.some((x) => x.method === 'snapshot'))
              fail('a snapshot was captured anyway');
          }),
        },
        {
          name: 'seed-no-credential-persists',
          when: () => opts.seed?.().token !== undefined,
          run: withProvider('seed-no-credential-persists', async (r, fail) => {
            const f = opts.seed?.() as ConformanceSeedFixture;
            const token = f.token ?? '';
            const h = await seeded(r, f).ensureRunning(`goal:conformance-${randomUUID()}`);
            const dir = '/workspace/repo';
            // (a) never in a create spec
            if (creates(r).some((c) => JSON.stringify(c.args).includes(token)))
              fail('(a) the token reached a create spec');
            const checksFrom = r.calls.length;
            // (b) not anywhere in the workspace filesystem
            const grep = await drain(
              r.provider.exec(h, 'grep -rlF -e "$ETHOS_PROBE" /workspace', {
                env: { ETHOS_PROBE: token },
              }),
            );
            if (grep.code !== 1)
              fail(`(b) the token is in the workspace filesystem: ${grep.stdout.trim()}`);
            // (c) no credential config
            const cfg = await drain(
              r.provider.exec(h, `git -C "${dir}" config --get-regexp 'credential\\..*'`, {
                env: {},
              }),
            );
            if (cfg.stdout.trim() !== '')
              fail('(c) credential configuration persisted in .git/config');
            // (d) no userinfo on origin
            const origin = await drain(
              r.provider.exec(h, `git -C "${dir}" remote get-url origin`, { env: {} }),
            );
            if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(origin.stdout.trim()))
              fail('(d) the origin URL carries userinfo');
            // (e) a capture happened only after the seeder's own no-credential check
            const calls = r.calls.slice(0, checksFrom);
            const snapAt = calls.findIndex((x) => x.method === 'snapshot');
            if (snapAt >= 0) {
              const checked = calls
                .slice(0, snapAt)
                .some(
                  (x) => x.method === 'exec' && String(x.args[1]).includes('remote get-url origin'),
                );
              if (!checked)
                fail('(e) the seed snapshot was captured before the no-credential check');
            }
          }),
        },
      ]
    : [];

  const proxyCase: ConformanceCase = {
    name: 'proxy-secret-never-inside',
    when: (c) => c.credentialProxy && (opts.proxy !== undefined || !opts.live),
    run: () =>
      proxySecretNeverInside(
        makeProvider,
        opts.proxy ?? {
          allowedHost: 'api.example.test',
          otherHost: 'other.example.test',
          echoPath: '/headers',
        },
        {
          template: spec.template,
          cpu: spec.cpu,
          memoryMb: spec.memoryMb,
          backstopIdleMs: spec.backstopIdleMs,
        },
        (msg) => {
          throw new SandboxConformanceError('proxy-secret-never-inside', msg);
        },
      ),
  };
  const closeout = closeoutCases({
    make: makeProvider,
    live: opts.live,
    fakeNetwork: opts.fakeNetwork === true,
    ...(opts.egressProbe ? { probe: opts.egressProbe } : {}),
    spec: (egress) => ({ ...boxSpec(randomUUID()), ...(egress ? { egress } : {}) }),
    fail: (name, msg) => {
      throw new SandboxConformanceError(name, msg);
    },
  });
  return [...cases, ...seedCases, proxyCase, ...closeout];
}

/**
 * Register every case as a named vitest `it` under one `describe`. A case
 * that does not apply to the provider's capabilities (or needs `live` /
 * `seed`) is reported as skipped, never silently passed.
 */
export function runSandboxProviderConformance(
  makeProvider: () => SandboxProvider | Promise<SandboxProvider>,
  opts: ConformanceOptions,
  title = 'sandbox provider conformance',
): void {
  const cases = sandboxProviderConformanceCases(makeProvider, opts);
  let probed: SandboxProvider | undefined;
  describe(title, () => {
    for (const c of cases) {
      it(c.name, async (ctx) => {
        probed ??= await makeProvider();
        if (!c.when(probed.capabilities, probed)) {
          ctx.skip();
          return;
        }
        await c.run();
      });
    }
  });
}
