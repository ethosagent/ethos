import type { ModelProfile } from '@ethosagent/types';

/** One row of `MODEL_CATALOG` (model-catalog.ts). Its own module so the row
 *  files (model-catalog-rows-*.ts) can name it without importing the catalog. */
export interface ModelCatalogEntry {
  providerId: string;
  modelId: string;
  label: string;
  contextWindow: number;
  default?: boolean;
  /** §7 keystone — optional per-model profile (sampling defaults, tool-call
   *  format, output-token cap). Absent for models without a profile, in which
   *  case no defaults are applied and behavior is byte-identical to today. */
  profile?: ModelProfile;
  /** ISO date (`YYYY-MM-DD`, UTC) the vendor retires this model. A row that
   *  carries it is deprecated but still served: its `label` says
   *  `deprecated — retires <date>`, and from that date on it drops out of every
   *  listing (`getModelsForProvider`, `listedModels`) while the lookups
   *  (`lookupContextWindow`, `lookupProfile`, `lookupCatalogModel`) keep
   *  answering, so a config that names it keeps working until the vendor turns
   *  it off. Pinned by __tests__/model-catalog-retirement.test.ts. */
  retiresOn?: string;
}
