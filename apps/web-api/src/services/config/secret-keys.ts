import {
  isPluginSettingKey,
  isSandboxProviderSecret,
  sandboxPluginOf,
  sandboxProviderNameError,
} from '@ethosagent/config';

// Config keys whose value is a vault reference the service must clean up when the key is
// dropped. `ConfigRepository.deletePassthroughKeys` is deliberately vault-blind, so the caller
// that knows a key carried a credential parses the ref that was STORED and removes it after the
// write (`ConfigService.deleteOrphanedSecrets`). Moved out of `config.service.ts` (size gate).

/** Whether dropping `key` from config.yaml may orphan a vault entry. */
export function isDroppableSecretKey(key: string): boolean {
  return (
    /^webhooks\.[^.]+\.secret$/.test(key) ||
    /^voice\.(?:(?:tts|stt|realtime)\.)?providers\.[^.]+\.apiKey$/.test(key) ||
    // Telephony credentials. Reachable from the UI for the first time in this phase, and both
    // are cleared by dropping their whole block (`voiceTrunkProvider: null`,
    // `voiceLivekitUrl: null`), which deletes the only config key pointing at the vault entry.
    /^voice\.trunk\.(?:password|webhookSecret)$/.test(key) ||
    /^voice\.livekit\.(?:apiKey|apiSecret)$/.test(key) ||
    // Same shape: cleared by dropping the whole block (`browser.proxyServer: null`).
    key === 'browser.proxy.password' ||
    // A sandbox env variable removed from Settings (`executionSandbox.env.<NAME>: null`).
    /^execution\.sandbox\.env\.[A-Z_][A-Z0-9_]*$/.test(key) ||
    // A sandbox provider credential cleared from Settings (a `secret` field of
    // `SANDBOX_PROVIDER_FIELDS`, e.g. `providers.e2b.apiKey: null`), or any plugin provider's
    // key (plan 08 Task 3.4). Settings stores a reference under a plugin key only for a declared
    // secret (`setPluginProvider`); a plain field holding one is refused (`pluginSettingValueError`,
    // @ethosagent/config).
    isProviderSecretKey(key) ||
    // The git seed clone token cleared from Settings (`seed.tokenSecret: null`).
    key === 'execution.sandbox.seed.git.tokenSecret'
  );
}

const PROVIDER_PREFIX = 'execution.sandbox.providers.';
/** `execution.sandbox.providers.<name>.<field>` in config's key grammar (`buildSandbox`). */
function isProviderSecretKey(key: string): boolean {
  if (!key.startsWith(PROVIDER_PREFIX)) return false;
  const rest = key.slice(PROVIDER_PREFIX.length);
  const dot = rest.lastIndexOf('.');
  if (dot <= 0) return false;
  const [name, field] = [rest.slice(0, dot), rest.slice(dot + 1)];
  if (sandboxPluginOf(name) === undefined) return isSandboxProviderSecret(name, field);
  return sandboxProviderNameError(name) === null && isPluginSettingKey(field);
}
