// The registry of sandbox provider factories (plan 08 S2). Built-ins and
// plugins (`registerSandboxProvider`, @ethosagent/plugin-sdk) register here;
// wiring resolves the operator's `execution.sandbox.provider` against it.

import {
  type SandboxProviderFactory,
  type SandboxProviderRegistration,
  type SandboxProviderRegistry,
  sandboxProviderOptionsError,
} from '@ethosagent/types';

/** `fake`, `e2b`, or `<pluginId>/<name>`. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/i;

export class DefaultSandboxProviderRegistry implements SandboxProviderRegistry {
  private readonly factories = new Map<string, SandboxProviderFactory>();
  private readonly registrations = new Map<string, SandboxProviderRegistration>();

  /**
   * Refuses a bad name, a duplicate, and declared settings or pricing that fail
   * `sandboxProviderOptionsError` (packages/types): every registration path ends here, so no
   * Settings row or price is ever built from an unchecked declaration.
   */
  register(
    name: string,
    factory: SandboxProviderFactory,
    registration?: SandboxProviderRegistration,
  ): void {
    if (!NAME_RE.test(name)) {
      throw new Error(`sandbox provider name '${name}' must be <name> or <pluginId>/<name>`);
    }
    if (this.factories.has(name)) {
      throw new Error(`sandbox provider '${name}' is already registered`);
    }
    const why = sandboxProviderOptionsError(registration);
    if (why) throw new Error(`sandbox provider '${name}': ${why}`);
    this.factories.set(name, factory);
    if (registration) this.registrations.set(name, registration);
  }

  unregister(name: string): void {
    this.factories.delete(name);
    this.registrations.delete(name);
  }

  describe(name: string): SandboxProviderRegistration | undefined {
    return this.registrations.get(name);
  }

  get(name: string): SandboxProviderFactory | undefined {
    return this.factories.get(name);
  }

  list(): string[] {
    return [...this.factories.keys()].sort();
  }
}
