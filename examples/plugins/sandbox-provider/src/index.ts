// ethos-plugin-sandbox-example: registers the sandbox provider `sandbox-example/local` (the
// plugin id is its directory name, `~/.ethos/plugins/sandbox-example/`), with the Settings fields
// it reads and its compute rate. Ethos refuses the provider until the operator lists the plugin
// in `execution.sandbox.trustedPlugins`, then probes its capability claims once per version.

import type { EthosPluginApi } from '@ethosagent/plugin-sdk';
import type {
  SandboxProviderFactory,
  SandboxProviderPricing,
  SandboxProviderSettingField,
} from '@ethosagent/types';
import { createLocalSandboxProvider } from './provider';

export { createLocalSandboxProvider, LOCAL_CAPABILITIES, PROVIDER_NAME } from './provider';

/** Each becomes a Settings row and a key `execution.sandbox.providers.sandbox-example/local.<key>`. */
export const LOCAL_SETTINGS: SandboxProviderSettingField[] = [
  {
    key: 'endpoint',
    label: 'Sandbox server URL',
    kind: 'string',
    help: 'Where the sandbox server listens, e.g. http://127.0.0.1:4790.',
  },
  {
    key: 'token',
    label: 'API token',
    kind: 'secret',
    help: 'Sent as a bearer token; stored in the vault, never in config.yaml.',
  },
  { key: 'timeoutSeconds', label: 'Request timeout (seconds)', kind: 'number', min: 1, max: 300 },
  {
    key: 'claimMemory',
    label: 'Claim memory hibernate (demo)',
    kind: 'boolean',
    help: 'Over-claims on purpose: the startup probe downgrades it to filesystem.',
  },
];

/** Shown as "plugin-declared" in Settings and `ethos doctor`; prices the workspace cost cap. */
export const LOCAL_PRICING: SandboxProviderPricing = {
  vcpuSecondUsd: 0.00001,
  gibSecondUsd: 0.000002,
  source: 'example plugin (no real vendor)',
  asOf: '2026-11-29',
};

/** Where Ethos vaults the `token` setting: `execution/<pluginId>/<name>/<key>`. */
export const TOKEN_REF = 'execution/sandbox-example/local/token';

export const localSandboxFactory: SandboxProviderFactory = async ({ config, secrets }) => {
  const timeout = Number(config.timeoutSeconds ?? '30');
  const token = await secrets.get(TOKEN_REF);
  return createLocalSandboxProvider({
    endpoint: config.endpoint ?? 'http://127.0.0.1:4790',
    ...(token ? { token } : {}),
    timeoutMs: timeout * 1000,
    ...(config.claimMemory === 'true' ? { claims: { hibernate: 'memory' } } : {}),
  });
};

export function activate(api: EthosPluginApi): void {
  api.registerSandboxProvider('local', localSandboxFactory, {
    settings: LOCAL_SETTINGS,
    pricing: LOCAL_PRICING,
  });
}

export function deactivate(): void {}
