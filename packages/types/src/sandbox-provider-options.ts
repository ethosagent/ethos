// Shape check for `registerSandboxProvider`'s options (plan 08 Tasks 3.4, 3.6). Pure, so the
// one registry every path registers through (`DefaultSandboxProviderRegistry.register`,
// @ethosagent/execution-sandbox) refuses a bad declaration before any Settings row or price
// is built from it. Pinned by `__tests__/sandbox-provider-options.test.ts`.

import type { SandboxProviderOptions, SandboxProviderSettingField } from './sandbox-provider';

/** A setting key: it becomes the last segment of a config.yaml key and of a vault ref. */
export const SANDBOX_SETTING_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Most fields one provider may declare. */
export const MAX_SANDBOX_SETTINGS = 32;
/** Highest per-second rate a plugin may declare (vCPU or GiB): $10/s is far above any vendor. */
export const MAX_SANDBOX_RATE_USD = 10;

const KINDS: ReadonlyArray<SandboxProviderSettingField['kind']> = [
  'string',
  'number',
  'boolean',
  'select',
  'secret',
];
const TEXT_MAX = 200;
const OPTION = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

function textError(what: string, v: unknown): string | null {
  if (typeof v !== 'string' || v.trim() === '' || v.length > TEXT_MAX) {
    return `${what} must be a non-empty string of at most ${TEXT_MAX} characters`;
  }
  return null;
}

function fieldError(f: SandboxProviderSettingField): string | null {
  if (typeof f.key !== 'string' || !SANDBOX_SETTING_KEY.test(f.key)) {
    return `setting key '${String(f.key)}' must match ${SANDBOX_SETTING_KEY.source}`;
  }
  const at = `setting '${f.key}'`;
  const label = textError(`${at} label`, f.label);
  if (label) return label;
  if (f.help !== undefined) {
    const help = textError(`${at} help`, f.help);
    if (help) return help;
  }
  if (!KINDS.includes(f.kind)) return `${at} kind must be one of ${KINDS.join(', ')}`;
  if (f.kind === 'select') {
    const o = f.options;
    if (!Array.isArray(o) || o.length === 0 || o.length > 50 || new Set(o).size !== o.length) {
      return `${at} is a select and needs 1-50 distinct options`;
    }
    if (!o.every((v) => typeof v === 'string' && OPTION.test(v))) {
      return `${at} options must match ${OPTION.source}`;
    }
  } else if (f.options !== undefined) {
    return `${at} declares options but is not a select`;
  }
  const bounds = [f.min, f.max].filter((b) => b !== undefined);
  if (bounds.length > 0) {
    if (f.kind !== 'number') return `${at} declares min/max but is not a number`;
    if (!bounds.every((b) => typeof b === 'number' && Number.isFinite(b))) {
      return `${at} min/max must be finite numbers`;
    }
    if (f.min !== undefined && f.max !== undefined && f.min > f.max) {
      return `${at} min is above max`;
    }
  }
  return null;
}

function rateError(what: string, v: unknown): string | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SANDBOX_RATE_USD
    ? null
    : `pricing ${what} must be a finite number from 0 to ${MAX_SANDBOX_RATE_USD}`;
}

/** Why `opts` is refused, or `null`. Every message names the offending field. */
export function sandboxProviderOptionsError(
  opts: SandboxProviderOptions | undefined,
): string | null {
  if (opts === undefined) return null;
  const settings = opts.settings ?? [];
  if (!Array.isArray(settings) || settings.length > MAX_SANDBOX_SETTINGS) {
    return `settings must be a list of at most ${MAX_SANDBOX_SETTINGS} fields`;
  }
  const seen = new Set<string>();
  for (const f of settings) {
    const why = fieldError(f);
    if (why) return why;
    if (seen.has(f.key)) return `setting key '${f.key}' is declared twice`;
    seen.add(f.key);
  }
  const p = opts.pricing;
  if (p !== undefined) {
    const why =
      rateError('vcpuSecondUsd', p.vcpuSecondUsd) ??
      rateError('gibSecondUsd', p.gibSecondUsd) ??
      textError('pricing source', p.source) ??
      (typeof p.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.asOf)
        ? null
        : 'pricing asOf must be a YYYY-MM-DD date');
    if (why) return why;
  }
  return null;
}
