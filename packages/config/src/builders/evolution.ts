import type { EthosConfig } from '../config-types';
import { splitList } from './utils';

/**
 * `evolution.*` (plan 05 Task C5, Config surfaces). Off by default; a personality participates
 * only when listed in `evolution.personalities` (D16 also refuses built-ins, enforced by the
 * harness composition in packages/wiring/src/harness.ts). One owner of the defaults: readers go
 * through `resolveEvolution`, never `?? 5` at a call site.
 */
export const EVOLUTION_DEFAULTS = {
  enabled: false,
  evalMode: 'dry',
  mutatorModel: '',
  maxGenerations: 5,
  childrenPerGeneration: 2,
  smokeTasks: 5,
  maxTrainTasks: 40,
  maxCostUsdPerGeneration: 2,
  maxCostUsdPerRun: 10,
  patience: 3,
  heldout: {
    perRun: 2,
    maxQueriesPerVersion: 20,
    minDelta: 0.03,
    minVerifiedShare: 0.7,
    maxCostRatio: 1.25,
  },
} as const;

export interface EvolutionSettings {
  enabled: boolean;
  personalities: string[];
  evalMode: 'dry' | 'sandbox';
  mutatorModel: string;
  maxGenerations: number;
  childrenPerGeneration: number;
  smokeTasks: number;
  maxTrainTasks: number;
  maxCostUsdPerGeneration: number;
  maxCostUsdPerRun: number;
  patience: number;
  heldout: {
    perRun: number;
    maxQueriesPerVersion: number;
    minDelta: number;
    minVerifiedShare: number;
    maxCostRatio: number;
  };
}

export function resolveEvolution(config: Pick<EthosConfig, 'evolution'>): EvolutionSettings {
  const e = config.evolution;
  const d = EVOLUTION_DEFAULTS;
  return {
    enabled: e?.enabled ?? d.enabled,
    personalities: e?.personalities ?? [],
    evalMode: e?.evalMode ?? d.evalMode,
    mutatorModel: e?.mutatorModel ?? d.mutatorModel,
    maxGenerations: e?.maxGenerations ?? d.maxGenerations,
    childrenPerGeneration: e?.childrenPerGeneration ?? d.childrenPerGeneration,
    smokeTasks: e?.smokeTasks ?? d.smokeTasks,
    maxTrainTasks: e?.maxTrainTasks ?? d.maxTrainTasks,
    maxCostUsdPerGeneration: e?.maxCostUsdPerGeneration ?? d.maxCostUsdPerGeneration,
    maxCostUsdPerRun: e?.maxCostUsdPerRun ?? d.maxCostUsdPerRun,
    patience: e?.patience ?? d.patience,
    heldout: {
      perRun: e?.heldout?.perRun ?? d.heldout.perRun,
      maxQueriesPerVersion: e?.heldout?.maxQueriesPerVersion ?? d.heldout.maxQueriesPerVersion,
      minDelta: e?.heldout?.minDelta ?? d.heldout.minDelta,
      minVerifiedShare: e?.heldout?.minVerifiedShare ?? d.heldout.minVerifiedShare,
      maxCostRatio: e?.heldout?.maxCostRatio ?? d.heldout.maxCostRatio,
    },
  };
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]*$/i;

function bad(key: string, raw: string, expected: string): never {
  throw new Error(`Invalid ${key} "${raw}". Expected ${expected}.`);
}

/** Whole-string validation (parseInt/parseFloat accept "8 cases"), the same rule as `learningReplay.*`. */
function int(kv: Record<string, string>, key: string, min: number): number | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isSafeInteger(n) && n >= min)) bad(key, raw, `an integer of ${min} or more`);
  return n;
}

function positive(kv: Record<string, string>, key: string): number | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isFinite(n) && n > 0)) bad(key, raw, 'a positive number');
  return n;
}

function fraction(kv: Record<string, string>, key: string): number | undefined {
  const raw = kv[key];
  if (raw === undefined) return undefined;
  const n = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : Number.NaN;
  if (!(Number.isFinite(n) && n >= 0 && n <= 1)) bad(key, raw, 'a number from 0 to 1');
  return n;
}

export function buildEvolutionConfig(kv: Record<string, string>): EthosConfig['evolution'] {
  if (!Object.keys(kv).some((k) => k.startsWith('evolution.'))) return undefined;
  const p = (k: string) => `evolution.${k}`;

  const enabledRaw = kv[p('enabled')];
  if (enabledRaw !== undefined && enabledRaw !== 'true' && enabledRaw !== 'false') {
    bad(p('enabled'), enabledRaw, 'true or false');
  }
  const evalMode = kv[p('evalMode')];
  if (evalMode !== undefined && evalMode !== 'dry' && evalMode !== 'sandbox') {
    bad(p('evalMode'), evalMode, 'dry or sandbox');
  }
  const personalities =
    kv[p('personalities')] === undefined ? undefined : splitList(kv[p('personalities')]);
  for (const id of personalities ?? []) {
    if (!SAFE_ID.test(id)) bad(p('personalities'), id, 'a comma-separated list of personality ids');
  }

  const perRun = int(kv, p('heldout.perRun'), 1);
  const maxQueries = int(kv, p('heldout.maxQueriesPerVersion'), 1);
  const minDelta = fraction(kv, p('heldout.minDelta'));
  const minVerified = fraction(kv, p('heldout.minVerifiedShare'));
  const maxCostRatio = positive(kv, p('heldout.maxCostRatio'));
  const heldout = {
    ...(perRun !== undefined ? { perRun } : {}),
    ...(maxQueries !== undefined ? { maxQueriesPerVersion: maxQueries } : {}),
    ...(minDelta !== undefined ? { minDelta } : {}),
    ...(minVerified !== undefined ? { minVerifiedShare: minVerified } : {}),
    ...(maxCostRatio !== undefined ? { maxCostRatio } : {}),
  };

  const set = <T>(name: string, v: T | undefined) => (v !== undefined ? { [name]: v } : {});
  return {
    ...(enabledRaw !== undefined ? { enabled: enabledRaw === 'true' } : {}),
    ...(personalities !== undefined ? { personalities } : {}),
    ...(evalMode !== undefined ? { evalMode } : {}),
    ...(kv[p('mutatorModel')] !== undefined ? { mutatorModel: kv[p('mutatorModel')] } : {}),
    ...set('maxGenerations', int(kv, p('maxGenerations'), 1)),
    ...set('childrenPerGeneration', int(kv, p('childrenPerGeneration'), 1)),
    ...set('smokeTasks', int(kv, p('smokeTasks'), 1)),
    ...set('maxTrainTasks', int(kv, p('maxTrainTasks'), 1)),
    ...set('maxCostUsdPerGeneration', positive(kv, p('maxCostUsdPerGeneration'))),
    ...set('maxCostUsdPerRun', positive(kv, p('maxCostUsdPerRun'))),
    ...set('patience', int(kv, p('patience'), 1)),
    ...(Object.keys(heldout).length > 0 ? { heldout } : {}),
  };
}
