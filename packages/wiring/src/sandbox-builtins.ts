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

import {
  AGENTCORE_LIVE_VERIFIED,
  createAgentCoreSandboxProvider,
} from '@ethosagent/execution-agentcore';
import { createDaytonaSandboxProvider, DAYTONA_LIVE_VERIFIED } from '@ethosagent/execution-daytona';
import { createE2BSandboxProvider, E2B_LIVE_VERIFIED } from '@ethosagent/execution-e2b';
import {
  FLY_MACHINES_LIVE_VERIFIED,
  FLY_MACHINES_MANIFEST,
  flyMachinesProviderFactory,
} from '@ethosagent/execution-fly-machines';
import { createModalSandboxProvider, MODAL_LIVE_VERIFIED } from '@ethosagent/execution-modal';
import { createVercelSandboxProvider, VERCEL_LIVE_VERIFIED } from '@ethosagent/execution-vercel';
import type { SandboxProviderFactory } from '@ethosagent/types';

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
