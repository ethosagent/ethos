// Settings -> Execution -> Sandbox: form shape, patch and provider-capability logic
// (plan 08-sandbox-providers Task 0.10). Pure, so every rule is testable without a DOM.

import {
  defaultSandboxProxyPrefix,
  pluginFieldSpec,
  type SandboxProviderFieldSpec,
  SandboxProviderFields,
  SandboxProxyDefaultHeader,
  type SandboxSettingField,
  SandboxWorkloadKinds,
} from '@ethosagent/web-contracts';
import type { rpc } from '../../../rpc';
import { type ConfigGetData, type ConfigUpdatePatch, strOrNull } from './config-types';

/** One row of `execution.sandboxProviders`: the contract's own type, never a copy. */
export type SandboxProviderView = Awaited<
  ReturnType<typeof rpc.execution.sandboxProviders>
>[number];

/**
 * The documented defaults of the keys that have one (`SANDBOX_DEFAULTS` in
 * `packages/config/src/builders/sandbox.ts`; apps/web does not depend on that package, so
 * `sandbox-settings.test.ts` pins this copy to it). A value equal to its default saves as
 * `null`, which deletes the key: an untouched page must not write default lines.
 */
export const SANDBOX_FORM_DEFAULTS = {
  idleMinutes: 5,
  backstopExtraMinutes: 5,
  retainHours: 24,
  activityBufferLines: 500,
  cpu: 2,
  memoryMb: 4096,
} as const;

/** Seed defaults (`resolveSandbox` in packages/config: ref `main`, depth 1). Saved as null. */
const SEED_FORM_DEFAULTS = { ref: 'main', depth: 1 } as const;

export type SandboxWorkloadKind = (typeof SandboxWorkloadKinds)[number];

export interface SandboxFormValues {
  remote: 'ssh' | 'sandbox';
  /** Blank = no deployment default provider. */
  provider: string;
  /**
   * `execution.sandbox.for.<id>`: the per-personality pin, '' = not pinned. Also written by the
   * personality's Execution tab (`personalityProviderPatch`), with the same encoding
   * (`sandboxPinValue`), so the two cannot disagree about what a choice saves.
   */
  for: Record<string, string>;
  idleMinutes: number | null;
  backstopExtraMinutes: number | null;
  retainHours: number | null;
  /** null = derived (retainHours x 7). */
  snapshotTtlHours: number | null;
  maxCostUsd: number | null;
  egressAllow: string[];
  region: string;
  template: string;
  cpu: number | null;
  memoryMb: number | null;
  /** NAME -> '' keeps the stored value, text replaces it, null removes the variable. */
  env: Record<string, string | null>;
  /** NAME -> redacted preview of the stored value. Display only; never sent. */
  envPreviews: Record<string, string | null>;
  /**
   * `execution.sandbox.proxy.<NAME>.*` (plan 08 Wave 4), one entry per proxy entry saved or added
   * on this page. `error` is display only (why a hand-edited entry is refused); never sent.
   */
  proxy: Record<string, SandboxProxyFormValues>;
  /**
   * `execution.sandbox.providers.<name>.<field>` (plan 08 Task 1.2), one block per provider in
   * `SandboxProviderFields`. A secret field is write-only: '' keeps the stored value, text
   * replaces it, null removes it and its vault entry. Other fields: blank = unset.
   */
  providers: Record<string, Record<string, string | null>>;
  /** Redacted previews of the stored secret fields. Display only; never sent. */
  providerPreviews: Record<string, Record<string, string | null>>;
  /** `execution.sandbox.workloads` (Task 1.4); all four = the default, saved as no line. */
  workloads: SandboxWorkloadKind[];
  /** `execution.sandbox.trustedPlugins` (plan 08 S14); empty = no plugin provider resolves. */
  trustedPlugins: string[];
  /** `execution.sandbox.probe` (plan 08 S13); off = the default, saved as no line. */
  probe: boolean;
  /**
   * Each loaded plugin provider's declared fields (`providerSettings`, Task 3.4): which plugin
   * blocks `providers` holds and how they save. Display only; never sent.
   */
  providerSettings: Record<string, SandboxSettingField[]>;
  /** `execution.sandbox.activity.*` (Task 1.5.1); the default 500 saves as no line. */
  activity: { bufferLines: number | null };
  /** `execution.sandbox.seed.*` (Task 1.3). */
  seed: SeedFormValues;
}

export interface SandboxProxyFormValues {
  enabled: boolean;
  hosts: string[];
  header: string;
  prefix: string;
  error: string | null;
}

export interface SeedFormValues {
  /** Blank = no seeding. */
  url: string;
  ref: string;
  depth: number | null;
  /** Write-only: '' keeps the stored token, text replaces it, null removes it and its vault entry. */
  tokenSecret: string | null;
  /** Redacted preview of the stored token. Display only; never sent. */
  tokenSecretPreview: string | null;
  reuseSnapshot: boolean;
}

export function sandboxFormFromConfig(d: ConfigGetData['executionSandbox']): SandboxFormValues {
  const env: Record<string, string | null> = {};
  for (const name of Object.keys(d.envPreviews)) env[name] = '';
  return {
    remote: d.remote,
    provider: d.provider ?? '',
    for: { ...d.for },
    idleMinutes: d.idleMinutes,
    backstopExtraMinutes: d.backstopExtraMinutes,
    retainHours: d.retainHours,
    snapshotTtlHours: d.snapshotTtlHours,
    maxCostUsd: d.maxCostUsd,
    egressAllow: [...d.egressAllow],
    region: d.region ?? '',
    template: d.template ?? '',
    cpu: d.cpu,
    memoryMb: d.memoryMb,
    env,
    envPreviews: { ...d.envPreviews },
    // Every binding gets an entry, saved or default, so its row group starts filled in.
    proxy: Object.fromEntries(
      [...new Set([...Object.keys(d.envPreviews), ...Object.keys(d.proxy)])].map((name) => {
        const e = d.proxy[name];
        return [
          name,
          e
            ? { ...e, hosts: [...e.hosts] }
            : {
                enabled: false,
                hosts: [],
                header: SandboxProxyDefaultHeader,
                prefix: defaultSandboxProxyPrefix(SandboxProxyDefaultHeader),
                error: null,
              },
        ];
      }),
    ),
    ...providersFormFromConfig(d),
    workloads: [...d.workloads],
    trustedPlugins: [...d.trustedPlugins],
    probe: d.probe,
    providerSettings: { ...d.providerSettings },
    activity: { bufferLines: d.activity.bufferLines },
    seed: {
      url: d.seed.url ?? '',
      ref: d.seed.ref,
      depth: d.seed.depth,
      tokenSecret: '',
      tokenSecretPreview: d.seed.tokenSecretPreview,
      reuseSnapshot: d.seed.reuseSnapshot,
    },
  };
}

const orNull = (v: number | null, def: number): number | null =>
  v === null || v === def ? null : v;

/** The saved value of one `execution.sandbox.for.<id>` choice: '' (not pinned) removes the key. */
export function sandboxPinValue(value: string): string | null {
  return value === '' ? null : value;
}

/** The `executionSandbox` block of `config.update`. */
export function buildSandboxPatch(
  s: SandboxFormValues,
): NonNullable<ConfigUpdatePatch['executionSandbox']> {
  // Only the pins the form holds: a personality never pinned nor touched here is not sent.
  const pins = Object.entries(s.for).flatMap(([id, v]) =>
    v === undefined ? [] : [[id, sandboxPinValue(v)] as const],
  );
  return {
    remote: s.remote === 'sandbox' ? 'sandbox' : null,
    provider: strOrNull(s.provider),
    ...(pins.length > 0 ? { for: Object.fromEntries(pins) } : {}),
    idleMinutes: orNull(s.idleMinutes, SANDBOX_FORM_DEFAULTS.idleMinutes),
    backstopExtraMinutes: orNull(
      s.backstopExtraMinutes,
      SANDBOX_FORM_DEFAULTS.backstopExtraMinutes,
    ),
    retainHours: orNull(s.retainHours, SANDBOX_FORM_DEFAULTS.retainHours),
    snapshotTtlHours: s.snapshotTtlHours,
    maxCostUsd: s.maxCostUsd,
    egressAllow: s.egressAllow.length > 0 ? s.egressAllow : null,
    region: strOrNull(s.region),
    template: strOrNull(s.template),
    cpu: orNull(s.cpu, SANDBOX_FORM_DEFAULTS.cpu),
    memoryMb: orNull(s.memoryMb, SANDBOX_FORM_DEFAULTS.memoryMb),
    env: { ...s.env },
    proxy: proxyPatch(s.proxy, s.env),
    providers: providersPatch(s.providers, s.providerSettings),
    workloads: isAllWorkloads(s.workloads) ? null : [...s.workloads],
    trustedPlugins: s.trustedPlugins.length > 0 ? [...s.trustedPlugins] : null,
    probe: s.probe ? true : null,
    activity: {
      bufferLines: orNull(s.activity.bufferLines, SANDBOX_FORM_DEFAULTS.activityBufferLines),
    },
    seed: {
      url: strOrNull(s.seed.url),
      ref: s.seed.ref === '' || s.seed.ref === SEED_FORM_DEFAULTS.ref ? null : s.seed.ref,
      depth: orNull(s.seed.depth, SEED_FORM_DEFAULTS.depth),
      tokenSecret: s.seed.tokenSecret,
      reuseSnapshot: s.seed.reuseSnapshot ? null : false,
    },
  };
}

/**
 * Per binding: a default saves as null (no line): enabled off, header `Authorization`, the
 * header's default prefix. An empty prefix on an `Authorization` header is sent as '' (no prefix).
 */
function proxyPatch(
  p: SandboxFormValues['proxy'],
  env: SandboxFormValues['env'],
): NonNullable<NonNullable<ConfigUpdatePatch['executionSandbox']>['proxy']> {
  const out: NonNullable<NonNullable<ConfigUpdatePatch['executionSandbox']>['proxy']> = {};
  // A removed binding takes its proxy entry with it (there is nothing left to proxy).
  for (const [name, value] of Object.entries(env)) if (value === null) out[name] = null;
  for (const [name, e] of Object.entries(p)) {
    if (out[name] === null) continue;
    // A row group the operator touched on a new binding holds only the fields they set.
    const header = (e?.header ?? '').trim() || SandboxProxyDefaultHeader;
    const prefix = e?.prefix ?? defaultSandboxProxyPrefix(header);
    out[name] = {
      enabled: e?.enabled ? true : null,
      hosts: e?.hosts && e.hosts.length > 0 ? [...e.hosts] : null,
      header: header === SandboxProxyDefaultHeader ? null : header,
      prefix: prefix === defaultSandboxProxyPrefix(header) ? null : prefix,
    };
  }
  return out;
}

/** Why the proxy switch is disabled for the selected provider, or null when it can proxy. */
export function proxyDisabledReason(p: SandboxProviderView | undefined): string | null {
  if (!p) return 'Select a sandbox provider first: the switch follows its capabilities.';
  if (!p.capabilities.credentialProxy) {
    return `Provider ${p.name} cannot proxy credentials, so a proxied secret would be refused rather than put in the box env.`;
  }
  return null;
}

function providersFormFromConfig(
  d: ConfigGetData['executionSandbox'],
): Pick<SandboxFormValues, 'providers' | 'providerPreviews'> {
  const providers: SandboxFormValues['providers'] = {};
  const providerPreviews: SandboxFormValues['providerPreviews'] = {};
  for (const [name, fields] of Object.entries(sandboxFieldTable(d.providerSettings))) {
    const values: Record<string, string | null> = {};
    const previews: Record<string, string | null> = {};
    for (const [field, spec] of Object.entries(fields)) {
      if (spec.secret) {
        values[field] = '';
        previews[field] = d.providerPreviews[name]?.[field] ?? null;
      } else values[field] = d.providers[name]?.[field] ?? '';
    }
    providers[name] = values;
    providerPreviews[name] = previews;
  }
  return { providers, providerPreviews };
}

/** Secret fields as typed ('' keeps, null clears); other fields blank -> null (unset). */
function providersPatch(
  p: SandboxFormValues['providers'],
  providerSettings: SandboxFormValues['providerSettings'],
): Record<string, Record<string, string | null>> {
  const out: Record<string, Record<string, string | null>> = {};
  for (const [name, fields] of Object.entries(sandboxFieldTable(providerSettings))) {
    const values: Record<string, string | null> = {};
    for (const [field, spec] of Object.entries(fields)) {
      const v = p[name]?.[field];
      values[field] = spec.secret ? (v === undefined ? '' : v) : strOrNull(v ?? '');
    }
    out[name] = values;
  }
  return out;
}

/**
 * The built-in field table plus each loaded plugin provider's declared fields, mapped to the same
 * specs (`pluginFieldSpec`: string→text, select→enum, ...). The ONE table the form, the patch and
 * the renderer read, so a plugin's fields take no second UI path (plan 08 Task 3.4).
 */
export function sandboxFieldTable(
  providerSettings: Readonly<Record<string, readonly SandboxSettingField[]>> = {},
): Record<string, Record<string, SandboxProviderFieldSpec>> {
  const table: Record<string, Record<string, SandboxProviderFieldSpec>> = {
    ...SandboxProviderFields,
  };
  for (const [name, settings] of Object.entries(providerSettings)) {
    table[name] = Object.fromEntries(settings.map((f) => [f.key, pluginFieldSpec(f)]));
  }
  return table;
}

/** Every kind selected (any order) is the default: saved as no `workloads` line. */
function isAllWorkloads(w: readonly string[]): boolean {
  return SandboxWorkloadKinds.every((k) => w.includes(k));
}

export interface SandboxControlState {
  /** The provider cannot pin a region. */
  regionDisabled: boolean;
  /** The provider has no idle backstop of its own, so the extra minutes mean nothing. */
  backstopDisabled: boolean;
  /** The provider cannot allow named hosts: an allowlist falls back to block-all (honoured: false). */
  egressUnhonoured: boolean;
  /** The provider cannot snapshot (or cannot hibernate), so a seed is always cloned, never reused. */
  seedReuseDisabled: boolean;
}

/** Which controls the selected provider's declared capabilities leave without effect. */
export function sandboxControlState(p: SandboxProviderView | undefined): SandboxControlState {
  if (!p) {
    return {
      regionDisabled: false,
      backstopDisabled: false,
      egressUnhonoured: false,
      seedReuseDisabled: false,
    };
  }
  const c = p.capabilities;
  return {
    regionDisabled: c.regions === 'unpinnable',
    backstopDisabled: c.idleBackstop === 'none',
    egressUnhonoured: c.egress !== 'domain' && c.egress !== 'cidr+domain',
    // Mirrors the seed engine's `canReuse` (extensions/execution-sandbox/src/seed.ts).
    seedReuseDisabled: !c.snapshot || c.hibernate === 'none',
  };
}

/** One provider's ledger metrics as the pane shows them (plan 08 Task 1.6). */
export interface SandboxMetricsRow {
  name: string;
  workspaces: number;
  /** `p50 / p95 (count)`, or a dash when the provider never restored. */
  restore: string;
  pauseRefusals: number;
  downgrades: number;
  seedSnapshots: number;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function sandboxMetricsRows(list: readonly SandboxProviderView[]): SandboxMetricsRow[] {
  return list.map(({ name, metrics: m }) => ({
    name,
    workspaces: m.workspaces,
    restore:
      m.restoreP50Ms === null || m.restoreP95Ms === null
        ? '—'
        : `${seconds(m.restoreP50Ms)} / ${seconds(m.restoreP95Ms)} (${m.restores})`,
    pauseRefusals: m.pauseRefusals,
    downgrades: m.downgrades,
    seedSnapshots: m.seedSnapshots,
  }));
}

/**
 * One provider as a select option, for the deployment default and the per-personality override
 * alike. A provider that is not offered (Fly Machines until its live exec check) is listed but
 * disabled, so its existence and its keys stay visible; `config.update` refuses it anyway
 * (`sandboxProviderOfferError`, packages/wiring). A provider never run against its real vendor
 * says so.
 */
export function sandboxProviderOption(p: SandboxProviderView): {
  value: string;
  label: string;
  disabled: boolean;
} {
  if (!p.offered) {
    return {
      value: p.name,
      label: `${p.name} — needs a live exec check before use; see docs`,
      disabled: true,
    };
  }
  const notes = [
    ...(p.configError ? ['settings refused'] : p.available ? [] : ['not available']),
    ...(p.trusted === false ? ['plugin not trusted'] : []),
    ...(p.probe?.status === 'failed' ? ['probe failed'] : []),
    ...(p.liveVerified ? [] : ['not live-verified']),
  ];
  return {
    value: p.name,
    label: notes.length > 0 ? `${p.name} — ${notes.join(', ')}` : p.name,
    disabled: false,
  };
}

/** Label of the "not pinned" choice; a pin is the only per-personality route (see the pane help). */
export const SANDBOX_NOT_PINNED_LABEL = 'not pinned';

/** The per-personality pin's options: not pinned, then every provider (`sandboxProviderOption`). */
export function sandboxPinOptions(providers: readonly SandboxProviderView[]) {
  return [{ value: '', label: SANDBOX_NOT_PINNED_LABEL }, ...providers.map(sandboxProviderOption)];
}
