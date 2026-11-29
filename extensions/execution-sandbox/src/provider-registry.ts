// The registry of sandbox provider factories (plan 08 S2). Built-ins and
// plugins (`registerSandboxProvider`, @ethosagent/plugin-sdk) register here;
// wiring resolves the operator's `execution.sandbox.provider` against it.

import type { SandboxProviderFactory, SandboxProviderRegistry } from '@ethosagent/types';

/** `fake`, `e2b`, or `<pluginId>/<name>`. */
const NAME_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/i;

export class DefaultSandboxProviderRegistry implements SandboxProviderRegistry {
  private readonly factories = new Map<string, SandboxProviderFactory>();

  register(name: string, factory: SandboxProviderFactory): void {
    if (!NAME_RE.test(name)) {
      throw new Error(`sandbox provider name '${name}' must be <name> or <pluginId>/<name>`);
    }
    if (this.factories.has(name)) {
      throw new Error(`sandbox provider '${name}' is already registered`);
    }
    this.factories.set(name, factory);
  }

  unregister(name: string): void {
    this.factories.delete(name);
  }

  get(name: string): SandboxProviderFactory | undefined {
    return this.factories.get(name);
  }

  list(): string[] {
    return [...this.factories.keys()].sort();
  }
}
