// The credential proxy decorator (plan 08 Wave 4, Task 4.0 "Decision"): provider-native header
// injection only. `withCredentialProxy(inner, { rules })` wraps the provider a lifecycle manager is
// built with; its create/restore/fork call the inner method, then bind the rules with
// `bindCredentialProxy(handle, spec.egress, rules)`, so the provider's egress proxy adds the header
// outside the box. Ethos runs no proxy. Guarantees, each with its enforcer:
//
//   - A proxied value never rides on the spec or into the box: rules reach the provider only
//     through `bindCredentialProxy` (the `CredentialProxyRule` port, packages/types), and the
//     backend leaves proxied names out of exec env (`SandboxBackendOptions.proxied`, backend.ts).
//     Pinned by `__tests__/credential-proxy.test.ts` and the kit case `proxy-secret-never-inside`
//     (conformance-proxy.ts).
//   - Egress is never widened: `proxyHostsAllowed` refuses, before the inner create or restore
//     runs, a rule host the plan does not already allow.
//   - Fail closed: a bind that fails after `create` destroys the new box and throws; after
//     `restore` it throws, so no exec runs unbound (the manager keeps the row hibernated).
//     Limitation: the restored box keeps running at the provider until its own idle backstop.
//   - Errors name the binding and the host only: a provider message is scrubbed of every rule
//     value first (`scrubInjected`, secret-scrub.ts).
//
// Only the lifecycle manager calls a decorated provider's lifecycle methods; this file calls each
// inner method once on its behalf (a pass-through, like effective-provider.ts), so
// `__tests__/single-owner.test.ts` allows it.

import {
  type CredentialProxyRule,
  type EgressPlan,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
} from '@ethosagent/types';
import { hostMatchesCeiling } from './egress';
import { scrubInjected } from './secret-scrub';

export interface CredentialProxyOptions {
  /** The rules for the next bind, values resolved now (a rotated value applies at the next bind). */
  rules: () => Promise<readonly CredentialProxyRule[]>;
}

/** Whether a provider can proxy: its effective flag and the port method (Task 4.0). */
export function credentialProxySupported(p: SandboxProvider): boolean {
  return p.capabilities.credentialProxy && typeof p.bindCredentialProxy === 'function';
}

/**
 * The words every refusal layer uses for a provider that cannot proxy: the posture and the backend
 * build (packages/wiring compose-sandbox.ts) and this decorator's create and restore.
 */
export function credentialProxyRefusalText(provider: string): string {
  return `sandbox provider '${provider}' cannot proxy credentials`;
}

/**
 * The first host `plan` does not already allow, or `undefined` when every host is allowed: `open`
 * allows all; `allowHosts` matches exactly or by `*.` suffix (`hostMatchesCeiling`, egress.ts);
 * `block` and `allowCidrs` allow none.
 */
export function proxyHostsAllowed(plan: EgressPlan, hosts: readonly string[]): string | undefined {
  if (plan.mode === 'open') return undefined;
  const allowed = plan.mode === 'allowHosts' ? (plan.hosts ?? []) : [];
  return hosts.find((host) => !hostMatchesCeiling(host, allowed));
}

/** Why a rule cannot be bound, or `null`: an empty host list, or a CR or LF in the value. */
export function credentialProxyRuleError(rule: CredentialProxyRule): string | null {
  if (rule.hosts.length === 0) return `credential proxy for ${rule.name} names no host`;
  if (/[\r\n]/.test(rule.value)) {
    return `credential proxy for ${rule.name}: the value contains a line break and cannot be a header`;
  }
  return null;
}

const refused = (message: string) => new SandboxProviderError('unsupported', false, message);

/** The rules for one bind, checked against the box's egress plan before any provider call. */
async function checkedRules(
  provider: string,
  egress: EgressPlan,
  o: CredentialProxyOptions,
): Promise<readonly CredentialProxyRule[]> {
  const rules = await o.rules();
  for (const rule of rules) {
    const why = credentialProxyRuleError(rule);
    if (why) throw refused(why);
    const host = proxyHostsAllowed(egress, rule.hosts);
    if (host !== undefined) {
      throw refused(
        `credential proxy for ${rule.name}: host ${host} is not allowed by this box's egress plan on ${provider}; a proxy never widens egress`,
      );
    }
  }
  return rules;
}

export function withCredentialProxy(
  inner: SandboxProvider,
  o: CredentialProxyOptions,
): SandboxProvider {
  const name = inner.capabilities.provider;
  /** The port method, or the one refusal: checked before any provider call. */
  const requireSupported = () => {
    const method = inner.bindCredentialProxy;
    if (!credentialProxySupported(inner) || !method)
      throw refused(credentialProxyRefusalText(name));
    return method;
  };
  const bind = async (
    method: NonNullable<SandboxProvider['bindCredentialProxy']>,
    h: SandboxHandle,
    egress: EgressPlan,
    rules: readonly CredentialProxyRule[],
  ): Promise<void> => {
    try {
      await method.call(inner, h, egress, rules);
    } catch (err) {
      // The whole value and the secret after its prefix (`Bearer <token>`): both are scrubbed.
      const values: Record<string, string> = {};
      for (const r of rules) {
        values[r.name] = r.value;
        const bare = r.value.slice(r.value.lastIndexOf(' ') + 1);
        if (bare.length >= 8 && bare !== r.value) values[`${r.name}_VALUE`] = bare;
      }
      const why = scrubInjected(err instanceof Error ? err.message : String(err), values);
      const what = rules.map((r) => `${r.name} → ${r.hosts.join(', ')}`).join('; ');
      const message = `credential proxy (${what}) could not be bound on ${name}: ${why}`;
      // The adapter's code and retryability survive (a transient bind is not `unsupported`).
      throw err instanceof SandboxProviderError
        ? new SandboxProviderError(err.code, err.retryable, message)
        : refused(message);
    }
  };
  /** Create-like: bind on the new box, or destroy it and throw. */
  const created = async (spec: SandboxSpec, make: () => Promise<SandboxHandle>) => {
    const method = requireSupported();
    const rules = await checkedRules(name, spec.egress, o);
    const h = await make();
    try {
      await bind(method, h, spec.egress, rules);
    } catch (err) {
      await inner.destroy(h);
      throw err;
    }
    return h;
  };
  const view: SandboxProvider = {
    capabilities: inner.capabilities,
    isAvailable: () => inner.isAvailable(),
    create: (spec, signal) => created(spec, () => inner.create(spec, signal)),
    exec: (h, cmd, opts) => inner.exec(h, cmd, opts),
    hibernate: (h, mode) => inner.hibernate(h, mode),
    async restore(h, spec) {
      const method = requireSupported();
      const rules = await checkedRules(name, spec.egress, o);
      const res = await inner.restore(h, spec);
      await bind(method, res.handle, spec.egress, rules);
      return res;
    },
    destroy: (h) => inner.destroy(h),
    status: (h) => inner.status(h),
    list: (tags) => inner.list(tags),
    readFile: (h, path) => inner.readFile(h, path),
    writeFile: (h, path, data) => inner.writeFile(h, path, data),
  };
  const { exposePort, fork, touch, snapshot } = inner;
  if (exposePort) view.exposePort = (h, port) => exposePort.call(inner, h, port);
  if (fork) view.fork = (h, spec) => created(spec, () => fork.call(inner, h, spec));
  if (touch) view.touch = (h, ms) => touch.call(inner, h, ms);
  if (snapshot) view.snapshot = (h, ttl) => snapshot.call(inner, h, ttl);
  return view;
}
