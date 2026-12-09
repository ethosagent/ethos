// The built-in sandbox providers (plan 08 Waves 1-2): one row per first-party adapter, with the
// two facts Settings and config validation read besides the factory.
//
//   - `offered`: whether the provider may be the active one (`execution.sandbox.provider` or a
//     `for.<id>` override). A provider that is not offered is still listed by the Settings catalog
//     (its keys stay visible and editable), but `registerBuiltinSandboxProviders` leaves it out of
//     every runtime registry, so a hand-edited config naming it is `provider-unknown` and nothing
//     runs; apps/web-api's `validateExecutionSandbox` refuses the write before that
//     (`sandboxProviderOfferError`). Fly Machines takes its flag from
//     `FLY_MACHINES_MANIFEST.offeredInSettings`, false until its live exec spike runs.
//   - `liveVerified`: whether the adapter has ever run against the real vendor; each adapter
//     exports the constant (`<NAME>_LIVE_VERIFIED`). Settings shows a "not live-verified" badge.
//
// Fly Machines takes an injected `fetch`; this composition root is the only place that binds it
// to the host's global `fetch` (the adapter never reaches for one). Pinned by
// `__tests__/sandbox-builtins.test.ts`.

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  AGENTCORE_LIVE_VERIFIED,
  createAgentCoreSandboxProvider,
} from '@ethosagent/execution-agentcore';
import { createDaytonaSandboxProvider, DAYTONA_LIVE_VERIFIED } from '@ethosagent/execution-daytona';
import {
  createDockerBoxProvider,
  createDockerBoxSandboxProvider,
  DOCKER_BOX_LIVE_VERIFIED,
  type DockerBoxDeps,
} from '@ethosagent/execution-docker-box';
import { createE2BSandboxProvider, E2B_LIVE_VERIFIED } from '@ethosagent/execution-e2b';
import {
  FLY_MACHINES_LIVE_VERIFIED,
  FLY_MACHINES_MANIFEST,
  flyMachinesProviderFactory,
} from '@ethosagent/execution-fly-machines';
import { createModalSandboxProvider, MODAL_LIVE_VERIFIED } from '@ethosagent/execution-modal';
import {
  createFakeSandboxProvider,
  type FakeUpstreamRequest,
} from '@ethosagent/execution-sandbox/testing';
import { createVercelSandboxProvider, VERCEL_LIVE_VERIFIED } from '@ethosagent/execution-vercel';
import type { SandboxProviderFactory, SandboxProviderRegistry, Storage } from '@ethosagent/types';

export interface BuiltinSandboxProvider {
  factory: SandboxProviderFactory;
  /** May be the active provider (default true); false keeps it listed in Settings but out of every runtime. */
  offered?: boolean;
  /** Has run against the real vendor at least once (`test:live`). */
  liveVerified: boolean;
}

export const BUILTIN_SANDBOX_PROVIDERS: Readonly<Record<string, BuiltinSandboxProvider>> = {
  e2b: { factory: createE2BSandboxProvider, liveVerified: E2B_LIVE_VERIFIED },
  modal: { factory: createModalSandboxProvider, liveVerified: MODAL_LIVE_VERIFIED },
  daytona: { factory: createDaytonaSandboxProvider, liveVerified: DAYTONA_LIVE_VERIFIED },
  vercel: { factory: createVercelSandboxProvider, liveVerified: VERCEL_LIVE_VERIFIED },
  agentcore: { factory: createAgentCoreSandboxProvider, liveVerified: AGENTCORE_LIVE_VERIFIED },
  docker: { factory: createDockerBoxSandboxProvider, liveVerified: DOCKER_BOX_LIVE_VERIFIED },
  [FLY_MACHINES_MANIFEST.name]: {
    factory: flyMachinesProviderFactory({ fetch: (u, i) => fetch(u, i) }),
    offered: FLY_MACHINES_MANIFEST.offeredInSettings,
    liveVerified: FLY_MACHINES_LIVE_VERIFIED,
  },
};

/** Whether a built-in may be the active provider (`offered` defaults to true). */
export function isOffered(b: BuiltinSandboxProvider): boolean {
  return b.offered !== false;
}

/** Why `name` cannot be the active provider, or `null`. Only a built-in can be not offered. */
export function sandboxProviderOfferError(name: string): string | null {
  const b = BUILTIN_SANDBOX_PROVIDERS[name];
  if (!b || isOffered(b)) return null;
  return `'${name}' is not offered yet: it needs a live exec check before use (see the sandboxes how-to)`;
}

/** The catalog's view of a provider: offered and live-verified. A plugin or dev provider is offered, never verified by Ethos. */
export function builtinFacts(name: string): { offered: boolean; liveVerified: boolean } {
  const b = BUILTIN_SANDBOX_PROVIDERS[name];
  return b
    ? { offered: isOffered(b), liveVerified: b.liveVerified }
    : { offered: true, liveVerified: false };
}

/** Providers registered only under a dev flag (plan 08 S5). */
export const DEV_SANDBOX_PROVIDERS = ['fake'] as const;

/** `['fake']` when `ETHOS_SANDBOX_FAKE=1`, else `[]`. Hosts pass their env; wiring reads none. */
export function devSandboxProvidersFromEnv(env: Record<string, string | undefined>): string[] {
  return env.ETHOS_SANDBOX_FAKE === '1' ? ['fake'] : [];
}

/** The dev fake's demo seed remote (no network: the fake's simulated git serves it). */
export const DEV_FAKE_SEED_URL = 'https://fake-git.invalid/ethos/demo.git';
/** The dev fake's state dir under the data dir (`state.json`, `upstream.log`). */
export const DEV_FAKE_STATE_DIR = 'sandbox-fake';

/** Its one commit. A 40-hex ref resolves to itself, so the drill needs no ref lookup. */
export const DEV_FAKE_SEED_COMMIT = 'e7405000000000000000000000000000000000de';

/**
 * The dev fake's upstream log, `<dataDir>/sandbox-fake/upstream.log`: one line per request the
 * fake `curl` made, with each header's name and a sha256 fingerprint of its value. It is what a
 * drill reads to see which host received a proxied header; no value is ever written.
 */
function fakeUpstreamLog(opts: BuiltinRegistration): (req: FakeUpstreamRequest) => void {
  const path = join(opts.dataDir, DEV_FAKE_STATE_DIR, 'upstream.log');
  return (req) => {
    const headers = Object.entries(req.headers)
      .map(([k, v]) => `${k}=sha256:${createHash('sha256').update(v).digest('hex').slice(0, 16)}`)
      .join(' ');
    void (async () => {
      await opts.storage.mkdir(join(opts.dataDir, DEV_FAKE_STATE_DIR));
      await opts.storage.append(path, `${req.host}${req.path} ${headers}\n`);
    })().catch(() => undefined);
  };
}

export interface BuiltinRegistration {
  devProviders: readonly string[];
  storage: Storage;
  dataDir: string;
  /**
   * G-MSN-WSFOLDER: the docker box provider's `workspaceMount` (`createMissionWorkspaceMounts().mountFor`).
   * Absent: a docker box never mounts anything. No other provider takes it.
   */
  dockerWorkspaceMount?: DockerBoxDeps['workspaceMount'];
  /**
   * G-MSN-WSNET: the docker box provider's `ownerOpenNetwork` (`createMissionWorkspaceMounts().networkOpenFor`).
   * Absent: a docker box is never opened. No other provider takes it.
   */
  dockerOwnerOpenNetwork?: DockerBoxDeps['ownerOpenNetwork'];
}

/**
 * Register the built-in providers (`BUILTIN_SANDBOX_PROVIDERS`, sandbox-builtins.ts; each usable
 * only once its credential is in the vault: its `isAvailable()` is that presence check), and the
 * dev `fake` only when flagged. A built-in that is not `offered` (Fly Machines until its live
 * spike) is never registered here: a runtime never builds it. Only the Settings catalog lists it,
 * into its own private registry (`sandboxCatalog`). A name already registered is left alone.
 * Pinned by `__tests__/sandbox-builtins.test.ts` ("the offered gate").
 */
export function registerBuiltinSandboxProviders(
  registry: SandboxProviderRegistry,
  opts: BuiltinRegistration,
): void {
  registerSandboxBuiltins(registry, opts, false);
}

export function registerSandboxBuiltins(
  registry: SandboxProviderRegistry,
  opts: BuiltinRegistration,
  includeUnoffered: boolean,
): void {
  for (const [name, b] of Object.entries(BUILTIN_SANDBOX_PROVIDERS)) {
    if (!isOffered(b) && !includeUnoffered) continue;
    if (registry.get(name)) continue;
    const mount = opts.dockerWorkspaceMount;
    const openNet = opts.dockerOwnerOpenNetwork;
    registry.register(
      name,
      name === 'docker' && (mount !== undefined || openNet !== undefined)
        ? (ctx) =>
            createDockerBoxProvider(ctx, {
              ...(mount !== undefined ? { workspaceMount: mount } : {}),
              ...(openNet !== undefined ? { ownerOpenNetwork: openNet } : {}),
            })
        : b.factory,
    );
  }
  if (opts.devProviders.includes('fake') && !registry.get('fake')) {
    registry.register('fake', ({ config }) =>
      createFakeSandboxProvider({
        mode: 'filesystem',
        // `execution.sandbox.providers.fake.credentialProxy` (plan 08 Wave 4 drill). The fake's
        // upstream log records header names and a value fingerprint, never a value.
        ...(config.credentialProxy === 'true'
          ? { credentialProxy: true, upstream: fakeUpstreamLog(opts) }
          : {}),
        egress: 'domain',
        snapshot: true,
        persist: { storage: opts.storage, dataDir: opts.dataDir },
        gitRemotes: {
          [DEV_FAKE_SEED_URL]: {
            branches: { main: DEV_FAKE_SEED_COMMIT },
            files: { 'README.md': '# ethos seed demo\n' },
          },
        },
      }),
    );
  }
}
