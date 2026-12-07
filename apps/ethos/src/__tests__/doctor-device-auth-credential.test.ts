import { type EthosConfig, resolveEffectiveConfig } from '@ethosagent/config';
import { InMemorySecretsResolver } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { providerChainLines } from '../commands/doctor';
import { formatResolvedLines } from '../commands/status';
import { chainCredentials, topLevelCredential } from '../lib/credential-status';

// A device-auth provider (codex) keeps its login in `secrets/providers/codex/tokens`, not in
// `apiKey`. `ethos doctor` and `ethos status` said "no key" / "none found" for it while mission
// preflight's llm_key check (`providerCredentialStatus`, @ethosagent/wiring) accepted it. They now
// ask the same function.

const CODEX: EthosConfig = {
  provider: 'codex',
  model: 'gpt-6.2-sol',
  apiKey: '',
  personality: 'engineer',
};

const plain = (s: string): string =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escapes.
  s.replace(/\x1b\[[0-9;]*m/g, '');

describe('device-auth providers are a present credential in doctor and status', () => {
  it('the top-level credential is not_needed for codex and missing for a keyless anthropic', async () => {
    const secrets = new InMemorySecretsResolver();
    expect(await topLevelCredential(CODEX, secrets)).toBe('not_needed');
    expect(await topLevelCredential({ ...CODEX, provider: 'anthropic' }, secrets)).toBe('missing');
  });

  it('the Resolved block does not say "none found" for codex', async () => {
    const resolved = resolveEffectiveConfig(CODEX, {}, { vaultRefs: [] });
    const credential = await topLevelCredential(CODEX, new InMemorySecretsResolver());
    const out = plain(
      formatResolvedLines(resolved, { stateDirFromEnv: false, credential }).join('\n'),
    );
    expect(out).not.toContain('none found');
    expect(out).not.toContain('ethos secrets set providers/codex/apiKey');
  });

  it('the chain line says no key is needed, not "no key", for a codex entry', async () => {
    const config: EthosConfig = {
      ...CODEX,
      providers: [
        { provider: 'codex', apiKey: '', model: 'gpt-6.2-sol' },
        { provider: 'anthropic', apiKey: '' },
      ],
    };
    const credentials = await chainCredentials(config, new InMemorySecretsResolver());
    const out = plain(providerChainLines(config, credentials).join('\n'));
    expect(out).toMatch(/1\. codex .*no key needed/);
    expect(out).toMatch(/2\. anthropic .*no key/);
    expect(out).not.toMatch(/2\. anthropic .*no key needed/);
  });
});
