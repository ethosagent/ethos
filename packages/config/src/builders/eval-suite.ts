import type { EthosConfig } from '../config-types';
import type { EvalAlertOrigin } from '../config-types-evolution';
import { parseConfigScalar } from '../scalar';
import { bad, int, SAFE_ID, splitList } from './utils';

/**
 * `evalSuite.*` (plan 02 F2, "Config surfaces"). Both scheduled runs are off by
 * default. One owner of the defaults: readers go through `resolveEvalSuite`,
 * never `?? 16` at a call site — the web Settings section (T8) renders these.
 */
export const EVAL_SUITE_DEFAULTS = {
  suites: ['engineer', 'researcher', 'reviewer'],
  maxConcurrency: 16,
  nightly: { enabled: false, cron: '0 2 * * *', samplePerPersonality: 40, budgetUsd: 3 },
  weekly: { enabled: false, cron: '0 2 * * 0', attempts: 2, budgetUsd: 40 },
  public: {
    swebenchVerified: {
      enabled: false,
      cron: '0 4 1 * *',
      budgetUsd: 100,
      registry: '',
      graderWorkers: 4,
      allowDockerSocket: false,
      sample: 50,
    },
  },
  alert: { origin: null, onClean: false },
} as const;

export interface EvalSuiteSettings {
  suites: string[];
  maxConcurrency: number;
  nightly: { enabled: boolean; cron: string; samplePerPersonality: number; budgetUsd: number };
  weekly: { enabled: boolean; cron: string; attempts: number; budgetUsd: number };
  public: {
    swebenchVerified: {
      enabled: boolean;
      cron: string;
      budgetUsd: number;
      registry: string;
      graderWorkers: number;
      /** Mounting the Docker socket is root on the host: off unless the operator opts in. */
      allowDockerSocket: boolean;
      /** Instances per monthly run; `0` means every imported instance. */
      sample: number;
    };
  };
  alert: { origin: EvalAlertOrigin | null; onClean: boolean };
}

/** `config.evalSuite` with `EVAL_SUITE_DEFAULTS` filled in. */
export function resolveEvalSuite(config: Pick<EthosConfig, 'evalSuite'>): EvalSuiteSettings {
  const e = config.evalSuite;
  const d = EVAL_SUITE_DEFAULTS;
  const swe = e?.public?.swebenchVerified;
  const dswe = d.public.swebenchVerified;
  return {
    suites: e?.suites ?? [...d.suites],
    maxConcurrency: e?.maxConcurrency ?? d.maxConcurrency,
    nightly: {
      enabled: e?.nightly?.enabled ?? d.nightly.enabled,
      cron: e?.nightly?.cron ?? d.nightly.cron,
      samplePerPersonality: e?.nightly?.samplePerPersonality ?? d.nightly.samplePerPersonality,
      budgetUsd: e?.nightly?.budgetUsd ?? d.nightly.budgetUsd,
    },
    weekly: {
      enabled: e?.weekly?.enabled ?? d.weekly.enabled,
      cron: e?.weekly?.cron ?? d.weekly.cron,
      attempts: e?.weekly?.attempts ?? d.weekly.attempts,
      budgetUsd: e?.weekly?.budgetUsd ?? d.weekly.budgetUsd,
    },
    public: {
      swebenchVerified: {
        enabled: swe?.enabled ?? dswe.enabled,
        cron: swe?.cron ?? dswe.cron,
        budgetUsd: swe?.budgetUsd ?? dswe.budgetUsd,
        registry: swe?.registry ?? dswe.registry,
        graderWorkers: swe?.graderWorkers ?? dswe.graderWorkers,
        allowDockerSocket: swe?.allowDockerSocket ?? dswe.allowDockerSocket,
        sample: swe?.sample ?? dswe.sample,
      },
    },
    alert: {
      origin: e?.alert?.origin ?? d.alert.origin,
      onClean: e?.alert?.onClean ?? d.alert.onClean,
    },
  };
}

const P = 'evalSuite.';

function bool(kv: Record<string, string>, key: string): boolean | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  if (raw !== 'true' && raw !== 'false') bad(key, raw, 'true or false');
  return raw === 'true';
}

/** A positive USD amount, validated as a whole string ("3usd" is refused, not read as 3). */
function usd(kv: Record<string, string>, key: string): number | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isFinite(n) && n > 0)) bad(key, raw, 'a positive number of US dollars');
  return n;
}

/**
 * Five whitespace-separated fields — the shape croner reads. Field contents are
 * not checked here (config does not depend on the scheduler); a bad field fails
 * that one job's reconcile in `seedAllSystemJobs`, which reports it.
 */
function cron(kv: Record<string, string>, key: string): string | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  if (raw.trim().split(/\s+/).length !== 5) bad(key, raw, 'a five-field cron expression');
  return raw;
}

/** `o`, or `undefined` when it has no key. */
function nonEmpty<T extends object>(o: T): T | undefined {
  return Object.keys(o).length > 0 ? o : undefined;
}

export function buildEvalSuiteConfig(kv: Record<string, string>): EthosConfig['evalSuite'] {
  if (!Object.keys(kv).some((k) => k.startsWith(P))) return undefined;
  const k = (name: string) => `${P}${name}`;

  let suites: string[] | undefined;
  const suitesRaw = kv[k('suites')];
  if (suitesRaw !== undefined) {
    suites = splitList(suitesRaw);
    if (suites.length === 0 || suites.some((id) => !SAFE_ID.test(id))) {
      bad(k('suites'), suitesRaw, 'a comma-separated, non-empty list of suite ids');
    }
  }

  const platform = kv[k('alert.origin.platform')];
  const chatId = kv[k('alert.origin.chatId')];
  const botKey = kv[k('alert.origin.botKey')];
  let origin: EvalAlertOrigin | undefined;
  if (platform !== undefined || chatId !== undefined || botKey !== undefined) {
    if (!platform || !chatId) {
      bad(
        k('alert.origin'),
        `platform=${platform ?? ''} chatId=${chatId ?? ''}`,
        'both evalSuite.alert.origin.platform and evalSuite.alert.origin.chatId',
      );
    }
    origin = { platform, chatId, ...(botKey ? { botKey } : {}) };
  }

  const swe = {
    enabled: bool(kv, k('public.swebenchVerified.enabled')),
    cron: cron(kv, k('public.swebenchVerified.cron')),
    budgetUsd: usd(kv, k('public.swebenchVerified.budgetUsd')),
    registry: kv[k('public.swebenchVerified.registry')],
    graderWorkers: int(kv, k('public.swebenchVerified.graderWorkers'), 1),
    allowDockerSocket: bool(kv, k('public.swebenchVerified.allowDockerSocket')),
    sample: int(kv, k('public.swebenchVerified.sample'), 0),
  };
  const swebenchVerified = nonEmpty({
    ...(swe.enabled !== undefined ? { enabled: swe.enabled } : {}),
    ...(swe.cron !== undefined ? { cron: swe.cron } : {}),
    ...(swe.budgetUsd !== undefined ? { budgetUsd: swe.budgetUsd } : {}),
    ...(swe.registry !== undefined ? { registry: swe.registry } : {}),
    ...(swe.graderWorkers !== undefined ? { graderWorkers: swe.graderWorkers } : {}),
    ...(swe.allowDockerSocket !== undefined ? { allowDockerSocket: swe.allowDockerSocket } : {}),
    ...(swe.sample !== undefined ? { sample: swe.sample } : {}),
  });

  const n = {
    enabled: bool(kv, k('nightly.enabled')),
    cron: cron(kv, k('nightly.cron')),
    samplePerPersonality: int(kv, k('nightly.samplePerPersonality'), 1),
    budgetUsd: usd(kv, k('nightly.budgetUsd')),
  };
  const nightly = nonEmpty({
    ...(n.enabled !== undefined ? { enabled: n.enabled } : {}),
    ...(n.cron !== undefined ? { cron: n.cron } : {}),
    ...(n.samplePerPersonality !== undefined
      ? { samplePerPersonality: n.samplePerPersonality }
      : {}),
    ...(n.budgetUsd !== undefined ? { budgetUsd: n.budgetUsd } : {}),
  });

  const w = {
    enabled: bool(kv, k('weekly.enabled')),
    cron: cron(kv, k('weekly.cron')),
    attempts: int(kv, k('weekly.attempts'), 1),
    budgetUsd: usd(kv, k('weekly.budgetUsd')),
  };
  const weekly = nonEmpty({
    ...(w.enabled !== undefined ? { enabled: w.enabled } : {}),
    ...(w.cron !== undefined ? { cron: w.cron } : {}),
    ...(w.attempts !== undefined ? { attempts: w.attempts } : {}),
    ...(w.budgetUsd !== undefined ? { budgetUsd: w.budgetUsd } : {}),
  });

  const onClean = bool(kv, k('alert.onClean'));
  const alert = nonEmpty({
    ...(origin !== undefined ? { origin } : {}),
    ...(onClean !== undefined ? { onClean } : {}),
  });

  const maxConcurrency = int(kv, k('maxConcurrency'), 1);
  return {
    ...(suites !== undefined ? { suites } : {}),
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...(nightly !== undefined ? { nightly } : {}),
    ...(weekly !== undefined ? { weekly } : {}),
    ...(swebenchVerified !== undefined ? { public: { swebenchVerified } } : {}),
    ...(alert !== undefined ? { alert } : {}),
  };
}

/** The `evalSuite.*` lines `writeConfig` emits, in the order the doc comment lists them. */
export function evalSuiteLines(cfg: NonNullable<EthosConfig['evalSuite']>): string[] {
  const lines: string[] = [];
  // Values go out raw: `serializeConfigLines` runs every line through
  // `renderConfigLine` (-> `renderConfigScalar`, the single owner of quoting),
  // so quoting here would double-quote. Only the explicit empty is spelled
  // `""`, as `renderConfigLine` leaves it. Pinned by config-eval-suite.test.ts.
  const put = (key: string, v: string | number | boolean | undefined) => {
    if (v !== undefined) lines.push(`${P}${key}: ${v === '' ? '""' : v}`);
  };
  if (cfg.suites !== undefined) put('suites', cfg.suites.join(', '));
  put('maxConcurrency', cfg.maxConcurrency);
  put('nightly.enabled', cfg.nightly?.enabled);
  put('nightly.cron', cfg.nightly?.cron);
  put('nightly.samplePerPersonality', cfg.nightly?.samplePerPersonality);
  put('nightly.budgetUsd', cfg.nightly?.budgetUsd);
  put('weekly.enabled', cfg.weekly?.enabled);
  put('weekly.cron', cfg.weekly?.cron);
  put('weekly.attempts', cfg.weekly?.attempts);
  put('weekly.budgetUsd', cfg.weekly?.budgetUsd);
  const swe = cfg.public?.swebenchVerified;
  put('public.swebenchVerified.enabled', swe?.enabled);
  put('public.swebenchVerified.cron', swe?.cron);
  put('public.swebenchVerified.budgetUsd', swe?.budgetUsd);
  put('public.swebenchVerified.registry', swe?.registry);
  put('public.swebenchVerified.graderWorkers', swe?.graderWorkers);
  put('public.swebenchVerified.allowDockerSocket', swe?.allowDockerSocket);
  put('public.swebenchVerified.sample', swe?.sample);
  put('alert.origin.platform', cfg.alert?.origin?.platform);
  put('alert.origin.chatId', cfg.alert?.origin?.chatId);
  put('alert.origin.botKey', cfg.alert?.origin?.botKey);
  put('alert.onClean', cfg.alert?.onClean);
  return lines;
}

/**
 * `evalSuite.<field>`, `evalSuite.<group>.<field>`, `evalSuite.public.<suite>.<field>` and
 * `evalSuite.alert.origin.<field>: <value>` — the line parser's one hook for the section.
 * Returns whether `line` was an `evalSuite.*` line (its value is then stored in `kv`).
 */
export function collectEvalSuiteLine(line: string, kv: Record<string, string>): boolean {
  const evs = line.match(/^evalSuite\.(\w+(?:\.\w+){0,2}):\s*(.+)$/);
  if (!evs) return false;
  kv[`evalSuite.${evs[1]}`] = parseConfigScalar(evs[2] ?? '');
  return true;
}
