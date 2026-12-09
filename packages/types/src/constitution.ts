// Phase 2a (Lane D1) — the operator-authoritative constitution contract.
//
// A `Constitution` is the host operator's ceiling over every personality:
// budget caps, forbidden hosts/tools, observability floor, filesystem mount
// bounds, and execution-posture requirements. It is loaded from
// `~/.ethos/constitution.yaml` and enforced at wiring time. A malformed
// constitution drops the process into SAFE MODE (built-ins only, read-only
// toolsets); a hard violation throws `ConstitutionViolationError` and aborts
// the run.
//
// This interface is SCHEMA-FROZEN. The top-level field count is mirrored in
// `.constitution-field-count` at the repo root and enforced by the drift gate
// at `packages/types/src/__tests__/constitution-field-count.test.ts`. Adding a
// top-level field to `Constitution` without bumping `.constitution-field-count`
// in the same commit fails CI. Treat a field addition as a schema change, not a
// convenience tweak.

export interface Constitution {
  budget?: {
    maxUsdPerSession?: number;
  };
  forbidden?: {
    hosts?: string[];
    tools?: string[];
  };
  observability?: {
    minimum?: 'none' | 'redacted' | 'full';
  };
  filesystem?: {
    allowedMountRoots?: string[];
    deniedPathPrefixes?: string[];
  };
  execution?: {
    requireSandbox?: boolean;
    forbidLocal?: boolean;
  };
  initiatives?: {
    enabled?: boolean; // default true; false overrides every personality
    maxUsdPerDay?: number; // all personalities
    maxUsdPerDayPerPersonality?: number;
    selfStartPoolUsdPerDay?: number; // proposed default 0.50
    maxSelfStarted?: number; // default 2
    readableRoots?: string[]; // empty/absent = no source outside the personality's own reach
  };
  missions?: {
    enabled?: boolean; // default false; missions are opt-in
    allowYolo?: boolean;
    maxUsdPerDay?: number;
    maxConcurrent?: number;
    maxLevel?: 0 | 1 | 2 | 3 | 4;
  };
}

/** Every key allowed inside `Constitution['initiatives']`; the loader rejects any other. */
export const CONSTITUTION_INITIATIVES_KEYS = [
  'enabled',
  'maxUsdPerDay',
  'maxUsdPerDayPerPersonality',
  'selfStartPoolUsdPerDay',
  'maxSelfStarted',
  'readableRoots',
] as const satisfies readonly (keyof NonNullable<Constitution['initiatives']>)[];

/**
 * Every key allowed inside `Constitution['missions']`; the loader rejects any other.
 * Enforcer: `validateMissions` (extensions/constitution/src/index.ts), pinned by
 * `extensions/constitution/src/__tests__/missions-block.test.ts`.
 */
export const CONSTITUTION_MISSIONS_KEYS = [
  'enabled',
  'allowYolo',
  'maxUsdPerDay',
  'maxConcurrent',
  'maxLevel',
] as const satisfies readonly (keyof NonNullable<Constitution['missions']>)[];

export const PERMISSIVE_DEFAULT_CONSTITUTION: Constitution = {};

export class ConstitutionViolationError extends Error {
  readonly code = 'CONSTITUTION_VIOLATION' as const;
  constructor(
    public readonly personalityId: string,
    public readonly reason: string,
  ) {
    super(`Personality "${personalityId}" violates the constitution: ${reason}`);
    this.name = 'ConstitutionViolationError';
  }
}

export interface ConstitutionClamp {
  personalityId: string;
  field: 'budgetCapUsd';
  declared: number;
  clamped: number;
}

export interface ConstitutionEnforcement {
  clamps: ConstitutionClamp[];
}

export type ConstitutionLoadResult =
  | { status: 'loaded'; constitution: Constitution }
  | { status: 'missing'; constitution: Constitution }
  | { status: 'malformed'; error: string };
