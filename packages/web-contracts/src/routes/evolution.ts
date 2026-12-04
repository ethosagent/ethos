import { oc } from '@orpc/contract';
import {
  EvolutionDiffInputSchema,
  EvolutionDiffOutputSchema,
  EvolutionMetricsInputSchema,
  EvolutionMetricsOutputSchema,
  EvolutionRestoreInputSchema,
  EvolutionRestoreOutputSchema,
  EvolutionSendInputSchema,
  EvolutionSendOutputSchema,
  EvolutionStatusInputSchema,
  EvolutionStatusOutputSchema,
  EvolutionTreeInputSchema,
  EvolutionTreeOutputSchema,
  EvolutionVariantInputSchema,
  EvolutionVariantOutputSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Harness evolution (plan 05 Task F2). Owner cookie + CSRF only: `evolution` is not a SCOPE_MAP
// namespace, so bearer API keys get 403. Status codes are in schema/evolution.ts.
// ---------------------------------------------------------------------------

/** @experimental */
export const evolution = {
  status: oc.input(EvolutionStatusInputSchema).output(EvolutionStatusOutputSchema),
  tree: oc.input(EvolutionTreeInputSchema).output(EvolutionTreeOutputSchema),
  variant: oc.input(EvolutionVariantInputSchema).output(EvolutionVariantOutputSchema),
  diff: oc.input(EvolutionDiffInputSchema).output(EvolutionDiffOutputSchema),
  send: oc.input(EvolutionSendInputSchema).output(EvolutionSendOutputSchema),
  restore: oc.input(EvolutionRestoreInputSchema).output(EvolutionRestoreOutputSchema),
  metrics: oc.input(EvolutionMetricsInputSchema).output(EvolutionMetricsOutputSchema),
};
