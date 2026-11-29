// Settings -> Execution -> Sandbox, per-provider keys (`execution.sandbox.providers.<name>.*`,
// plan 08 Task 1.2). The fields come from the web-contracts table `SandboxProviderFields` (the
// mirror of @ethosagent/config's `SANDBOX_PROVIDER_FIELDS`); this file adds only what a person
// reads: a title, an intro, and a label, help and placeholder per field. Adding a provider is
// one table entry in each layer plus its labels here; `__tests__/providers-parity.test.ts`
// fails when a field has no label, index row, applies badge or rendered control.

import { type SandboxProviderFieldSpec, SandboxProviderFields } from '@ethosagent/web-contracts';

export interface SandboxProviderFieldLabel {
  label: string;
  help: string;
  placeholder: string;
  /** Shown under "advanced" in the Settings index. */
  advanced?: boolean;
}

export interface SandboxProviderLabels {
  /** The prefix of the section's intro line, e.g. "E2B". */
  title: string;
  intro: string;
  /** Appended to the intro when the catalog reports the provider unavailable. */
  unavailable: string;
  fields: Readonly<Record<string, SandboxProviderFieldLabel>>;
}

export const SANDBOX_PROVIDER_LABELS: Readonly<Record<string, SandboxProviderLabels>> = {
  e2b: {
    title: 'E2B',
    intro: 'the key is stored in the secret vault and only a redacted preview is shown.',
    unavailable: 'No key is stored yet, so E2B is not available.',
    fields: {
      apiKey: {
        label: 'E2B API key',
        help: 'Write-only (execution.sandbox.providers.e2b.apiKey). Leave blank to keep the stored key; type to replace it. Applies at gateway restart.',
        placeholder: 'e2b_…',
      },
      domain: {
        label: 'E2B domain',
        help: "A self-hosted or BYOC E2B endpoint (execution.sandbox.providers.e2b.domain). Blank = E2B cloud (e2b.app). Setting it vouches for the endpoint's region, so a region pin is allowed after save. Applies at gateway restart.",
        placeholder: 'e2b.app',
        advanced: true,
      },
      template: {
        label: 'E2B template',
        help: "The E2B template boxes start from (execution.sandbox.providers.e2b.template); overrides Template above for E2B. Blank = Template above, else E2B's base.",
        placeholder: 'base',
      },
    },
  },
};

export interface SandboxProviderFieldRef {
  provider: string;
  field: string;
  spec: SandboxProviderFieldSpec;
  /** The config.yaml key. */
  key: string;
  /** The Settings form path, dotted. */
  formName: string;
  label: SandboxProviderFieldLabel;
}

/** Every provider field, in table order, with its keys and labels. */
export function sandboxProviderFieldRefs(): SandboxProviderFieldRef[] {
  const out: SandboxProviderFieldRef[] = [];
  for (const [provider, fields] of Object.entries(SandboxProviderFields)) {
    for (const [field, spec] of Object.entries(fields)) {
      out.push({
        provider,
        field,
        spec,
        key: `execution.sandbox.providers.${provider}.${field}`,
        formName: `executionSandbox.providers.${provider}.${field}`,
        label: SANDBOX_PROVIDER_LABELS[provider]?.fields[field] ?? {
          label: `${provider} ${field}`,
          help: `execution.sandbox.providers.${provider}.${field}`,
          placeholder: '',
        },
      });
    }
  }
  return out;
}
