// Settings -> Execution -> Sandbox, per-provider keys (`execution.sandbox.providers.<name>.*`,
// plan 08 Task 1.2). The fields come from the web-contracts table `SandboxProviderFields` (the
// mirror of @ethosagent/config's `SANDBOX_PROVIDER_FIELDS`); this file adds only what a person
// reads: a title, an intro, and a label, help and placeholder per field. Adding a provider is
// one table entry in each layer plus its labels here; `__tests__/providers-parity.test.ts`
// fails when a field has no label, index row, applies badge or rendered control.

import {
  pluginFieldSpec,
  type SandboxProviderFieldSpec,
  SandboxProviderFields,
  type SandboxSettingField,
} from '@ethosagent/web-contracts';
import type { SandboxProviderView } from './sandbox';

export interface SandboxProviderFieldLabel {
  label: string;
  help: string;
  placeholder: string;
  /** Shown under "advanced" in the Settings index. */
  advanced?: boolean;
  /** A warning shown under the control while the field holds a value (a boolean: while it is on). */
  warning?: string;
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
  modal: {
    title: 'Modal',
    intro:
      'the token pair is stored in the secret vault and only redacted previews are shown. Hibernate snapshots the filesystem and restores into a new box.',
    unavailable: 'No token pair is stored yet, so Modal is not available.',
    fields: {
      tokenId: {
        label: 'Modal token id',
        help: 'Write-only (execution.sandbox.providers.modal.tokenId). Leave blank to keep the stored value. Applies at gateway restart.',
        placeholder: 'ak-…',
      },
      tokenSecret: {
        label: 'Modal token secret',
        help: 'Write-only (execution.sandbox.providers.modal.tokenSecret). Leave blank to keep the stored value. Applies at gateway restart.',
        placeholder: 'as-…',
      },
      app: {
        label: 'Modal app',
        help: 'The Modal App boxes are created under (execution.sandbox.providers.modal.app). Blank = ethos-sandbox.',
        placeholder: 'ethos-sandbox',
        advanced: true,
      },
      environment: {
        label: 'Modal environment',
        help: "The Modal environment (execution.sandbox.providers.modal.environment). Blank = your profile's default.",
        placeholder: 'main',
        advanced: true,
      },
      template: {
        label: 'Modal image',
        help: 'A registry image boxes start from (execution.sandbox.providers.modal.template); overrides Template above for Modal. Blank = Debian slim with git.',
        placeholder: 'python:3.12-slim',
      },
      snapshotTtlHours: {
        label: 'Modal snapshot lifetime (hours)',
        help: 'How long a hibernate or seed snapshot image lives on Modal (execution.sandbox.providers.modal.snapshotTtlHours, 1 to 8760). Blank = 720 (30 days).',
        placeholder: '720',
        advanced: true,
      },
      snapshotOnExecEnd: {
        label: 'Snapshot after every command',
        help: "Snapshot the box filesystem after every command ends (execution.sandbox.providers.modal.snapshotOnExecEnd, default on). Why: Modal's idle backstop terminates a box with no warning, so without a recent snapshot its files are lost; with one, the box restores. Cost: one filesystem snapshot per command end, billed by Modal as image storage until the snapshot lifetime passes, plus a short delay after each command. Turn it off to snapshot only on hibernate. Applies at gateway restart.",
        placeholder: 'true',
        advanced: true,
      },
      gpu: {
        label: 'Modal GPU',
        help: 'A GPU for every box, such as T4 or A100:2 (execution.sandbox.providers.modal.gpu). Blank = no GPU. GPU time is billed by Modal and not priced by Ethos.',
        placeholder: 'T4',
        advanced: true,
      },
    },
  },
  daytona: {
    title: 'Daytona',
    intro: 'the API key is stored in the secret vault and only a redacted preview is shown.',
    unavailable: 'No key is stored yet, so Daytona is not available.',
    fields: {
      apiKey: {
        label: 'Daytona API key',
        help: 'Write-only (execution.sandbox.providers.daytona.apiKey). Leave blank to keep the stored key. Applies at gateway restart.',
        placeholder: 'dtn_…',
      },
      target: {
        label: 'Daytona target',
        help: 'The Daytona region boxes run in (execution.sandbox.providers.daytona.target), used when Region above is blank. Blank = your account default.',
        placeholder: 'us',
      },
      hibernate: {
        label: 'Daytona hibernate mode',
        help: 'filesystem stops the box and keeps its disk; memory pauses it and keeps running processes, on VM-class boxes only (any other box falls back to filesystem, counted as a downgrade). Default filesystem (execution.sandbox.providers.daytona.hibernate).',
        placeholder: 'filesystem',
        advanced: true,
      },
    },
  },
  vercel: {
    title: 'Vercel Sandbox',
    intro:
      'the token is stored in the secret vault; the team and project ids are plain. All three are needed.',
    unavailable: 'No token, team id or project id yet, so Vercel is not available.',
    fields: {
      token: {
        label: 'Vercel token',
        help: 'Write-only (execution.sandbox.providers.vercel.token). Leave blank to keep the stored token. Applies at gateway restart.',
        placeholder: 'vercel_…',
      },
      teamId: {
        label: 'Vercel team id',
        help: 'The team that owns the sandboxes (execution.sandbox.providers.vercel.teamId).',
        placeholder: 'team_…',
      },
      projectId: {
        label: 'Vercel project id',
        help: 'The project sandboxes belong to (execution.sandbox.providers.vercel.projectId).',
        placeholder: 'prj_…',
      },
      plan: {
        label: 'Vercel plan',
        help: 'Your Vercel plan sets the longest session: hobby 45 minutes, pro 24 hours (execution.sandbox.providers.vercel.plan). Default hobby, the shorter one.',
        placeholder: 'hobby',
      },
      image: {
        label: 'Vercel image',
        help: "The image boxes start from (execution.sandbox.providers.vercel.image); overrides Template above for Vercel. Blank = Vercel's default image.",
        placeholder: 'node24',
        advanced: true,
      },
    },
  },
  agentcore: {
    title: 'AWS AgentCore Code Interpreter',
    intro:
      'the AWS keys are stored in the secret vault and only redacted previews are shown. There is no pause: without a workspace mount a hibernate loses the box.',
    unavailable: 'No access key, secret key or region yet, so AgentCore is not available.',
    fields: {
      accessKeyId: {
        label: 'AWS access key id',
        help: 'Write-only (execution.sandbox.providers.agentcore.accessKeyId). The host AWS credential chain is never used. Applies at gateway restart.',
        placeholder: 'AKIA…',
      },
      secretAccessKey: {
        label: 'AWS secret access key',
        help: 'Write-only (execution.sandbox.providers.agentcore.secretAccessKey). Applies at gateway restart.',
        placeholder: 'stored in the vault',
      },
      sessionToken: {
        label: 'AWS session token',
        help: 'Optional, for temporary credentials (execution.sandbox.providers.agentcore.sessionToken). Write-only.',
        placeholder: 'optional',
        advanced: true,
      },
      region: {
        label: 'AWS region',
        help: 'Required (execution.sandbox.providers.agentcore.region). The host AWS_REGION is not read.',
        placeholder: 'us-east-1',
      },
      codeInterpreterId: {
        label: 'Code interpreter id',
        help: 'The interpreter sessions start in (execution.sandbox.providers.agentcore.codeInterpreterId). Blank = aws.codeinterpreter.v1. Its network mode must match the setting below.',
        placeholder: 'aws.codeinterpreter.v1',
        advanced: true,
      },
      networkMode: {
        label: 'Interpreter network mode',
        help: "The interpreter's network mode (execution.sandbox.providers.agentcore.networkMode). SANDBOX is the only mode where Ethos can enforce egress; PUBLIC and VPC refuse every workspace unless you accept unfiltered egress below. Default SANDBOX.",
        placeholder: 'SANDBOX',
      },
      workspaceMount: {
        label: 'Workspace mount',
        help: 'An EFS or S3 Files access point mounted at /workspace, as efs|<fileSystemArn>|<accessPointArn>|/workspace (execution.sandbox.providers.agentcore.workspaceMount). With it, a hibernate keeps the files on the mount.',
        placeholder: 'efs|arn:aws:…|arn:aws:…|/workspace',
        advanced: true,
        warning:
          "Single-tenant only: every workspace on this deployment shares the one file tree on the mount, so two goals see and overwrite each other's files.",
      },
      acceptUnfilteredEgress: {
        label: 'Accept unfiltered egress (PUBLIC or VPC only)',
        help: "Off by default. Ethos cannot filter a PUBLIC or VPC interpreter's egress, so it refuses every workspace, even one whose personality allows no network. Turn on only if you accept that commands in the box can reach any address, cloud metadata endpoints included. Applies at gateway restart.",
        placeholder: 'off',
        warning:
          'On: on a PUBLIC or VPC interpreter commands run with no egress filter and no cloud metadata deny floor. Every such workspace is reported honoured: false.',
      },
    },
  },
  'fly-machines': {
    title: 'Fly Machines',
    intro:
      'the API token is stored in the secret vault. Fly is not offered as the active provider yet: it needs a live exec check before use; see docs.',
    unavailable: 'No token or app yet, so Fly Machines is not available.',
    fields: {
      apiToken: {
        label: 'Fly API token',
        help: 'Write-only (execution.sandbox.providers.fly-machines.apiToken). Leave blank to keep the stored token. Applies at gateway restart.',
        placeholder: 'FlyV1 fm2_…',
      },
      app: {
        label: 'Fly app',
        help: 'Required: the Fly app machines and volumes are created in (execution.sandbox.providers.fly-machines.app).',
        placeholder: 'my-ethos-sandboxes',
      },
      region: {
        label: 'Fly region',
        help: "Where machines run when Region above is blank (execution.sandbox.providers.fly-machines.region). Blank = Fly's choice.",
        placeholder: 'iad',
      },
      volumeSizeGb: {
        label: 'Workspace volume (GB)',
        help: 'The volume mounted at /workspace, which keeps files across every hibernate (execution.sandbox.providers.fly-machines.volumeSizeGb, 1 to 500, default 5). Billed while stopped.',
        placeholder: '5',
        advanced: true,
      },
      image: {
        label: 'Fly image',
        help: 'The image machines boot (execution.sandbox.providers.fly-machines.image). Blank = docker.io/library/ubuntu:24.04.',
        placeholder: 'docker.io/library/ubuntu:24.04',
        advanced: true,
      },
      acceptUnfilteredEgress: {
        label: 'Accept unfiltered egress',
        help: "Off by default. Ethos cannot filter this provider's egress, so it refuses every workspace, even one whose personality allows no network. Turn on only if you accept that commands in the box can reach any address, cloud metadata endpoints included. Applies at gateway restart.",
        placeholder: 'off',
        warning:
          'On: commands run with no egress filter and no cloud metadata deny floor. Every workspace is reported honoured: false.',
      },
    },
  },
  fake: {
    title: 'Dev fake',
    intro:
      'the in-memory dev provider (ETHOS_SANDBOX_FAKE=1 only). It never runs anything on this machine.',
    unavailable: 'The dev fake is always available when the process was started with it.',
    fields: {
      credentialProxy: {
        label: 'Declare a credential proxy',
        help: 'Off by default. On, the fake declares credentialProxy and injects proxied headers outside its box, so a local drill shows the proxied path; off shows the refusal (execution.sandbox.providers.fake.credentialProxy). Applies at gateway restart.',
        placeholder: 'off',
        advanced: true,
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

/**
 * A plugin provider's declared fields (plan 08 Task 3.4, `providerSettings`) as the same refs the
 * built-ins have, so one renderer, one index and one patch builder serve both. The label and help
 * are the plugin's own; the help also names the key and that it is plugin-declared.
 */
export function pluginProviderFieldRefs(
  provider: string,
  settings: readonly SandboxSettingField[],
): SandboxProviderFieldRef[] {
  return settings.map((f) => {
    const key = `execution.sandbox.providers.${provider}.${f.key}`;
    const secret = f.kind === 'secret' ? ' Write-only: leave blank to keep the stored value.' : '';
    return {
      provider,
      field: f.key,
      spec: pluginFieldSpec(f),
      key,
      formName: `executionSandbox.providers.${provider}.${f.key}`,
      label: {
        label: f.label,
        help: `${f.help ? `${f.help} ` : ''}(${key}, declared by the plugin.)${secret} Applies at gateway restart.`,
        placeholder: f.kind === 'number' && f.min !== undefined ? `${f.min}–${f.max ?? ''}` : '',
      },
    };
  });
}

/**
 * Every provider field, in table order, with its keys and labels; then each loaded plugin
 * provider's declared fields (`providerSettings`, from `config.get`).
 */
export function sandboxProviderFieldRefs(
  providerSettings: Readonly<Record<string, readonly SandboxSettingField[]>> = {},
): SandboxProviderFieldRef[] {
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
  for (const [provider, settings] of Object.entries(providerSettings)) {
    out.push(...pluginProviderFieldRefs(provider, settings));
  }
  return out;
}

/**
 * Whether a field's control is disabled: its `disabledWhen` capability equals the value this
 * provider declares (`execution.sandboxProviders`). Unknown capabilities (catalog not loaded)
 * never disable.
 */
export function fieldDisabled(
  spec: SandboxProviderFieldSpec,
  caps: SandboxProviderView['capabilities'] | undefined,
): boolean {
  const when = spec.disabledWhen;
  if (!when || !caps) return false;
  return caps[when.capability] === when.equals;
}
