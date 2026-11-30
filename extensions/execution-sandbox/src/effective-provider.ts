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

export function providerView(inner: SandboxProvider, o: ProviderViewOptions): SandboxProvider {
  const tagged = (spec: SandboxSpec): SandboxSpec =>
    o.tags ? { ...spec, tags: { ...spec.tags, ...o.tags } } : spec;
  const view: SandboxProvider = {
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
  };
  const { exposePort, fork, touch, snapshot, bindCredentialProxy } = inner;
  if (exposePort) view.exposePort = (h, port) => exposePort.call(inner, h, port);
  if (fork) view.fork = (h, spec) => fork.call(inner, h, tagged(spec));
  if (touch) view.touch = (h, ms) => touch.call(inner, h, ms);
  if (snapshot) view.snapshot = (h, ttl) => snapshot.call(inner, h, ttl);
  // Wave 4: the credential-proxy port is a pass-through too, or a probed provider would lose it.
  if (bindCredentialProxy) {
    view.bindCredentialProxy = (h, egress, rules) =>
      bindCredentialProxy.call(inner, h, egress, rules);
  }
  return view;
}
