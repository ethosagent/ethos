// The manager-level egress fail-closed guard (plan sandbox-closeout T4). A provider whose
// EFFECTIVE `capabilities.egress` is `none` cannot enforce any network policy or the cloud
// metadata deny floor, so `withEgressGuard(inner, { acceptUnfiltered })` refuses its create,
// restore and fork with `SandboxProviderError('unsupported')` before the inner method runs, unless
// the operator opted in (`execution.sandbox.providers.<name>.acceptUnfilteredEgress: true`,
// read by `acceptsUnfilteredEgress`, egress.ts; the wiring passes it, compose-sandbox.ts).
// It reads the capabilities of the provider it wraps, so a provider the startup probe downgraded
// to `none` (`effectiveCapabilities`, probe.ts) is refused too. This holds for plugins as well as
// first-party adapters. The adapters' own checks (agentcore `checkEgress`, fly `assertEgress`)
// stay as a second line.
//
// Pinned by `__tests__/egress-guard.test.ts` and, through real wiring,
// `packages/wiring/src/__tests__/sandbox-egress-guard.test.ts`.
//
// Only the lifecycle manager calls a guarded provider's lifecycle methods; this file calls each
// inner method once on its behalf (a pass-through, like credential-proxy.ts), so
// `__tests__/single-owner.test.ts` allows it.

import { type SandboxProvider, SandboxProviderError } from '@ethosagent/types';
import { forwardOptional } from './effective-provider';

export interface EgressGuardOptions {
  /** The operator's `acceptUnfilteredEgress` opt-in for this provider. */
  acceptUnfiltered: boolean;
}

export function withEgressGuard(inner: SandboxProvider, o: EgressGuardOptions): SandboxProvider {
  const name = inner.capabilities.provider;
  /** Throws before any inner call when the box would run with no enforceable egress. */
  const admit = (): void => {
    if (inner.capabilities.egress !== 'none' || o.acceptUnfiltered) return;
    throw new SandboxProviderError(
      'unsupported',
      false,
      `sandbox provider '${name}' cannot enforce an egress policy or the cloud metadata deny floor; set execution.sandbox.providers.${name}.acceptUnfilteredEgress: true to run workspaces on it anyway`,
    );
  };
  return {
    capabilities: inner.capabilities,
    isAvailable: () => inner.isAvailable(),
    create: async (spec, signal) => {
      admit();
      return inner.create(spec, signal);
    },
    exec: (h, cmd, opts) => inner.exec(h, cmd, opts),
    hibernate: (h, mode) => inner.hibernate(h, mode),
    restore: async (h, spec) => {
      admit();
      return inner.restore(h, spec);
    },
    destroy: (h) => inner.destroy(h),
    status: (h) => inner.status(h),
    list: (tags) => inner.list(tags),
    readFile: (h, path) => inner.readFile(h, path),
    writeFile: (h, path, data) => inner.writeFile(h, path, data),
    ...forwardOptional(inner, {
      fork: (fork) => async (h, spec) => {
        admit();
        return fork(h, spec);
      },
    }),
  };
}
