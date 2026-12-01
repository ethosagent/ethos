import { EVOLUTION_DEFAULTS } from '@ethosagent/config';
import type { ConfigGetResult } from './get-result';
import { passBool, passNum, pickEnum, splitList } from './parse';
import type { ConfigUpdateInput } from './update-input';

// `evolution.*` read and write sides of ConfigService (plan 05 Task F4), pulled out of
// `config.service.ts` to keep it under the source-size gate. Values are validated on write by
// `EvolutionConfigPatchSchema` (web-contracts) and on load by `buildEvolutionConfig`
// (packages/config/src/builders/evolution.ts); defaults come from `EVOLUTION_DEFAULTS`, the one owner.

export function readEvolution(p: Record<string, string>): ConfigGetResult['evolution'] {
  const d = EVOLUTION_DEFAULTS;
  const n = (key: string, fallback: number): number => passNum(p, `evolution.${key}`, fallback);
  return {
    enabled: passBool(p, 'evolution.enabled', d.enabled),
    personalities: splitList(p['evolution.personalities']),
    evalMode: pickEnum(p['evolution.evalMode'], ['dry', 'sandbox'], d.evalMode),
    mutatorModel: p['evolution.mutatorModel'] ?? d.mutatorModel,
    maxGenerations: n('maxGenerations', d.maxGenerations),
    childrenPerGeneration: n('childrenPerGeneration', d.childrenPerGeneration),
    smokeTasks: n('smokeTasks', d.smokeTasks),
    maxTrainTasks: n('maxTrainTasks', d.maxTrainTasks),
    maxCostUsdPerGeneration: n('maxCostUsdPerGeneration', d.maxCostUsdPerGeneration),
    maxCostUsdPerRun: n('maxCostUsdPerRun', d.maxCostUsdPerRun),
    patience: n('patience', d.patience),
    heldout: {
      perRun: n('heldout.perRun', d.heldout.perRun),
      maxQueriesPerVersion: n('heldout.maxQueriesPerVersion', d.heldout.maxQueriesPerVersion),
      minDelta: n('heldout.minDelta', d.heldout.minDelta),
      minVerifiedShare: n('heldout.minVerifiedShare', d.heldout.minVerifiedShare),
      maxCostRatio: n('heldout.maxCostRatio', d.heldout.maxCostRatio),
    },
  };
}

/** Per-field merge of an `evolution` patch into the passthrough `set` (null clears one key). */
export function setEvolution(
  set: (key: string, v: string | number | boolean | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined) => void,
  e: NonNullable<ConfigUpdateInput['evolution']>,
): void {
  set('evolution.enabled', e.enabled);
  setList('evolution.personalities', e.personalities);
  set('evolution.evalMode', e.evalMode);
  set('evolution.mutatorModel', e.mutatorModel);
  set('evolution.maxGenerations', e.maxGenerations);
  set('evolution.childrenPerGeneration', e.childrenPerGeneration);
  set('evolution.smokeTasks', e.smokeTasks);
  set('evolution.maxTrainTasks', e.maxTrainTasks);
  set('evolution.maxCostUsdPerGeneration', e.maxCostUsdPerGeneration);
  set('evolution.maxCostUsdPerRun', e.maxCostUsdPerRun);
  set('evolution.patience', e.patience);
  set('evolution.heldout.perRun', e.heldout?.perRun);
  set('evolution.heldout.maxQueriesPerVersion', e.heldout?.maxQueriesPerVersion);
  set('evolution.heldout.minDelta', e.heldout?.minDelta);
  set('evolution.heldout.minVerifiedShare', e.heldout?.minVerifiedShare);
  set('evolution.heldout.maxCostRatio', e.heldout?.maxCostRatio);
}
