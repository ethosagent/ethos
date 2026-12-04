// The `evolution` block of the Settings form (plan 05 Task F4): its shape, the load from
// `config.get` and the page-Save patch. `evolution.personalities` is NOT in the form: it is written
// by the personality editor switch, and the page Save never touches it (the same omission
// `build-config-patch.ts` makes for `modelRouting`).

import {
  EVOLUTION_CONFIG_DEFAULTS as EVOLUTION_DEFAULTS,
  type EvolutionConfigPatch,
  type EvolutionConfigView,
} from '@ethosagent/web-contracts';

export interface EvolutionFormValues {
  enabled: boolean;
  evalMode: 'dry' | 'sandbox';
  mutatorModel: string;
  maxGenerations: number | null;
  childrenPerGeneration: number | null;
  smokeTasks: number | null;
  maxTrainTasks: number | null;
  maxCostUsdPerGeneration: number | null;
  maxCostUsdPerRun: number | null;
  patience: number | null;
  heldout: {
    perRun: number | null;
    maxQueriesPerVersion: number | null;
    minDelta: number | null;
    minVerifiedShare: number | null;
    maxCostRatio: number | null;
  };
}

export function evolutionFormValues(c: EvolutionConfigView): EvolutionFormValues {
  const { personalities: _personalities, ...rest } = c;
  return { ...rest, heldout: { ...c.heldout } };
}

/** A value equal to its default clears the key (null) so config.yaml does not pin defaults; blank clears too. */
function orNull<T>(value: T | null | undefined, fallback: T): T | null {
  return value === null || value === undefined || value === fallback ? null : value;
}

export function buildEvolutionPatch(v: EvolutionFormValues): EvolutionConfigPatch {
  const d = EVOLUTION_DEFAULTS;
  const h = d.heldout;
  return {
    enabled: v.enabled === d.enabled ? null : v.enabled,
    evalMode: orNull(v.evalMode, d.evalMode),
    mutatorModel: v.mutatorModel.trim() === '' ? null : v.mutatorModel.trim(),
    maxGenerations: orNull(v.maxGenerations, d.maxGenerations),
    childrenPerGeneration: orNull(v.childrenPerGeneration, d.childrenPerGeneration),
    smokeTasks: orNull(v.smokeTasks, d.smokeTasks),
    maxTrainTasks: orNull(v.maxTrainTasks, d.maxTrainTasks),
    maxCostUsdPerGeneration: orNull(v.maxCostUsdPerGeneration, d.maxCostUsdPerGeneration),
    maxCostUsdPerRun: orNull(v.maxCostUsdPerRun, d.maxCostUsdPerRun),
    patience: orNull(v.patience, d.patience),
    heldout: {
      perRun: orNull(v.heldout.perRun, h.perRun),
      maxQueriesPerVersion: orNull(v.heldout.maxQueriesPerVersion, h.maxQueriesPerVersion),
      minDelta: orNull(v.heldout.minDelta, h.minDelta),
      minVerifiedShare: orNull(v.heldout.minVerifiedShare, h.minVerifiedShare),
      maxCostRatio: orNull(v.heldout.maxCostRatio, h.maxCostRatio),
    },
  };
}
