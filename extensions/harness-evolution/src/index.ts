export {
  applyOp,
  canonicalManifest,
  manifestDiff,
  sha256Hex,
  VariantOpError,
  variantIdOf,
} from './manifest';
export { EVOLUTION_ARCHIVE_SCHEMA, EVOLUTION_ARCHIVE_VERSION } from './schema';
export {
  type ArchiveOptions,
  type EligibleVariant,
  EVOLUTION_DB_RELATIVE,
  SQLiteEvolutionArchive,
} from './store';
export {
  assertVariantPath,
  CONFIG_ALLOWLIST,
  checkVariantSurface,
  descriptorOf,
  SurfaceError,
  type SurfaceInput,
  type SurfaceRefusal,
  type SurfaceResult,
} from './surface';
export type * from './types';
