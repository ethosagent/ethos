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
    /^execution\.sandbox\.env\.[A-Z_][A-Z0-9_]*$/.test(key)
  );
}
