import type { EthosConfig } from '@ethosagent/config';
import type { SecretsResolver } from '@ethosagent/types';
import { type ProviderCredentialStatus, providerCredentialStatus } from '@ethosagent/wiring';

// Whether a provider has a credential, for `ethos doctor` and `ethos status`. One answer, the one
// mission preflight's `llm_key` check uses (`providerCredentialStatus`, packages/wiring/src/model-test.ts):
// a device-auth login (`codex`, `secrets/providers/codex/tokens`), a self-hosted runtime and an IAM
// role are `not_needed` (the credential does not live in `apiKey`), so neither command reports them as
// a missing key. Never returns or prints a secret value. Pinned by
// `__tests__/doctor-device-auth-credential.test.ts`.

/** The top-level `provider`/`apiKey` of the config. */
export function topLevelCredential(
  config: EthosConfig,
  secrets: SecretsResolver,
): Promise<ProviderCredentialStatus> {
  return providerCredentialStatus({ provider: config.provider, apiKey: config.apiKey }, secrets);
}

/** One status per `providers:` chain entry, in order. */
export function chainCredentials(
  config: EthosConfig,
  secrets: SecretsResolver,
): Promise<ProviderCredentialStatus[]> {
  return Promise.all((config.providers ?? []).map((p) => providerCredentialStatus(p, secrets)));
}
