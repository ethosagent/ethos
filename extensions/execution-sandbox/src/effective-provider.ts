// A delegating view of a provider (plan 08 S13): the same box operations, with the capabilities
// the startup probe left standing (`effectiveCapabilities`, ./probe.ts) and, for the probe's own
// box, extra tags (`ethos.probe=1`). It decides nothing and calls each provider method exactly
// once, on behalf of whoever called it, so the single-owner rule still holds: only the lifecycle
// manager calls a view's lifecycle methods (`__tests__/single-owner.test.ts` allows this file as
// a pass-through). Pinned by `__tests__/probe.test.ts` ("the view").

import type { SandboxCapabilities, SandboxProvider, SandboxSpec } from '@ethosagent/types';

export interface ProviderViewOptions {
  capabilities?: SandboxCapabilities;
  /** Merged into every create/restore/fork spec's tags (the probe's `ethos.probe=1`). */
  tags?: Readonly<Record<string, string>>;
}

/** The optional `SandboxProvider` members, forwarded by every wrapper through `forwardOptional`. */
const OPTIONAL = [
  'exposePort',
  'fork',
  'touch',
  'snapshot',
  'deleteSnapshot',
  'bindCredentialProxy',
] as const;
type OptionalKey = (typeof OPTIONAL)[number];

// Compile-time gate: a new optional member on `SandboxProvider` that is not in `OPTIONAL` fails
// typecheck here, so no wrapper can drop it unnoticed.
type DeclaredOptional = {
  [K in keyof SandboxProvider]-?: Record<never, never> extends Pick<SandboxProvider, K> ? K : never;
}[keyof SandboxProvider];
export const OPTIONAL_COVERS_CONTRACT: [Exclude<DeclaredOptional, OptionalKey>] extends [never]
  ? true
  : false = true;

/** How a wrapper changes one optional method; `null` leaves it off the wrapper. */
export type OptionalWraps = {
  [K in OptionalKey]?: ((method: NonNullable<SandboxProvider[K]>) => SandboxProvider[K]) | null;
};

/**
 * Every optional method `inner` has, bound to it, for a wrapper to spread over its required
 * members. `wraps[name]` replaces the plain pass-through (it receives the bound method); `null`
 * drops the method. A method `inner` lacks stays absent. The one place a new optional member is
 * added (`OPTIONAL`), pinned by `__tests__/forward-optional.test.ts`.
 */
export function forwardOptional(
  inner: SandboxProvider,
  wraps: OptionalWraps = {},
): Partial<Pick<SandboxProvider, OptionalKey>> {
  const out: Record<string, unknown> = {};
  for (const name of OPTIONAL) {
    const method: unknown = inner[name];
    if (typeof method !== 'function' || wraps[name] === null) continue;
    const bound = method.bind(inner);
    const wrap = wraps[name] as ((m: unknown) => unknown) | undefined;
    out[name] = wrap ? wrap(bound) : bound;
  }
  return out;
}

export function providerView(inner: SandboxProvider, o: ProviderViewOptions): SandboxProvider {
  const tagged = (spec: SandboxSpec): SandboxSpec =>
    o.tags ? { ...spec, tags: { ...spec.tags, ...o.tags } } : spec;
  return {
    capabilities: o.capabilities ?? inner.capabilities,
    isAvailable: () => inner.isAvailable(),
    create: (spec, signal) => inner.create(tagged(spec), signal),
    exec: (h, cmd, opts) => inner.exec(h, cmd, opts),
    hibernate: (h, mode) => inner.hibernate(h, mode),
    restore: (h, spec) => inner.restore(h, tagged(spec)),
    destroy: (h) => inner.destroy(h),
    status: (h) => inner.status(h),
    list: (tags) => inner.list(tags),
    readFile: (h, path) => inner.readFile(h, path),
    writeFile: (h, path, data) => inner.writeFile(h, path, data),
    // The credential-proxy port and every other optional method pass through, or a probed provider loses them.
    ...forwardOptional(inner, { fork: (fork) => (h, spec) => fork(h, tagged(spec)) }),
  };
}
