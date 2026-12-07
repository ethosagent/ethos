import type { EthosConfig } from '@ethosagent/config';
import type { ProviderCredentialStatus } from '@ethosagent/wiring';
import { c } from './doctor-shared';

/**
 * One chain entry's key note. `credential` is `providerCredentialStatus`'s verdict (the answer
 * mission preflight uses); without it only the inline `apiKey` is looked at.
 */
function keyNote(apiKey: string | undefined, credential: ProviderCredentialStatus | undefined) {
  if (credential === 'not_needed') return `${c.green}no key needed${c.reset}`;
  const set = credential === undefined ? Boolean(apiKey) : credential === 'set';
  return set ? 'key set' : `${c.yellow}no key${c.reset}`;
}

/**
 * The provider-chain lines of `ethos doctor`'s Config section — empty when
 * there is no `providers:` chain. The chain decides which provider every turn
 * runs on, and this command is the one whose job is "what is wrong with my
 * config"; it said nothing about it. Mirrors `ethos fallback list`: the runtime
 * runs the chain from two entries on and the top-level fields below that
 * (`createLLM`, packages/wiring), and unmodelled fields are listed by NAME
 * only. `credentials` (from `chainCredentials`, the check mission preflight uses) lets a
 * device-auth entry read "no key needed". Re-exported by doctor.ts; pinned by
 * `__tests__/doctor-provider-chain.test.ts`.
 */
export function providerChainLines(
  config: EthosConfig,
  credentials?: readonly ProviderCredentialStatus[],
): string[] {
  const chain = config.providers ?? [];
  if (chain.length === 0) return [];
  const lines: string[] = [];
  lines.push(
    chain.length >= 2
      ? `     chain:       ${chain.length} entries — entry 1 is primary, the top-level provider/apiKey/model are not in use`
      : `     chain:       1 entry — not in use, a chain takes effect at two entries; the top-level provider/apiKey/model run`,
  );
  for (const [i, p] of chain.entries()) {
    const extra = Object.keys(p.passthrough ?? {}).sort();
    lines.push(
      `       ${i + 1}. ${c.cyan}${p.provider}${c.reset}` +
        ` · ${p.model ?? '(inherits primary model)'}` +
        ` · ${keyNote(p.apiKey, credentials?.[i])}` +
        (p.baseUrl ? ` · ${p.baseUrl}` : '') +
        (p.apiVersion ? ` · apiVersion ${p.apiVersion}` : '') +
        (p.region ? ` · region ${p.region}` : '') +
        (p.awsProfile ? ` · profile ${p.awsProfile}` : '') +
        (extra.length > 0 ? ` · ${c.dim}also: ${extra.join(', ')}${c.reset}` : ''),
    );
  }
  return lines;
}
