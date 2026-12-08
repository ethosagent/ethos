import { z } from 'zod';
import { MissionStateSchema } from './missions';

// ---------------------------------------------------------------------------
// Missions live view (plan B2): the "now" line, a row per work item with its goal's phase, and the
// mission-level feed. Mirrors `MissionLive` (extensions/mission-runner/src/tell/live.ts); the phase
// enum is pinned against `GOAL_PHASES` by apps/ethos/src/commands/__tests__/mission-contract-drift.test.ts.
// Served by `missions.live` (RPC) and `/sse/missions/:id/live` (one frame per digest change).
// ---------------------------------------------------------------------------

export const MissionGoalPhaseSchema = z.enum([
  'not_started',
  'planning',
  'awaiting_checks',
  'running',
  'verifying',
  'in_review',
  'retrying',
  'diagnosing',
  'landing',
  'done',
  'failed',
  'blocked',
  'skipped',
]);
export type MissionGoalPhase = z.infer<typeof MissionGoalPhaseSchema>;

/**
 * The status icon for each phase (DESIGN.md: ✓/✗/⏳ only, always beside the word). The web row and the
 * CLI row read this one table.
 */
export const MISSION_PHASE_ICONS: Readonly<Record<MissionGoalPhase, '✓' | '✗' | '⏳'>> = {
  not_started: '⏳',
  planning: '⏳',
  awaiting_checks: '⏳',
  running: '⏳',
  verifying: '⏳',
  in_review: '⏳',
  retrying: '⏳',
  diagnosing: '⏳',
  landing: '⏳',
  done: '✓',
  failed: '✗',
  blocked: '✗',
  skipped: '✗',
};

/** What an item is in its version: plan work, the version's verify item, or a fix item. */
export const MissionItemRoleSchema = z.enum(['work', 'verify', 'fix']);
/** The label a role carries in front of the title; plan work has none. */
type MissionItemRole = z.infer<typeof MissionItemRoleSchema>;
export const MISSION_ROLE_LABELS: Readonly<Record<MissionItemRole, string>> = {
  work: '',
  verify: 'Verification',
  fix: 'Fix',
};

export const MissionFeedToneSchema = z.enum(['neutral', 'success', 'warning', 'error']);
export const MissionFeedCategorySchema = z.enum([
  'work',
  'decision',
  'landing',
  'blocked',
  'budget',
  'version',
]);

export const MissionLiveItemSchema = z.object({
  n: z.number().int().positive(),
  id: z.string(),
  title: z.string(),
  versionId: z.string().nullable(),
  state: z.string(),
  role: MissionItemRoleSchema,
  goalId: z.string().nullable(),
  phase: MissionGoalPhaseSchema,
  /** The phase word the server chose; the web and the CLI print it as is. */
  label: z.string(),
  attempt: z.number().int().positive().optional(),
  reason: z.string().optional(),
  /** Parked as a suspected Ethos bug: shown in --error with ✗. */
  ethosBug: z.boolean().optional(),
});
export type MissionLiveItem = z.infer<typeof MissionLiveItemSchema>;

export const MissionFeedRowSchema = z.object({
  id: z.string(),
  at: z.string(),
  category: MissionFeedCategorySchema,
  tone: MissionFeedToneSchema,
  /** Written by the server, so the web and the CLI show the same words. */
  sentence: z.string(),
  itemId: z.string().optional(),
  goalId: z.string().optional(),
});
export type MissionFeedRow = z.infer<typeof MissionFeedRowSchema>;

export const MissionNowLineSchema = z.object({
  sentence: z.string(),
  tone: MissionFeedToneSchema,
  phase: MissionGoalPhaseSchema.optional(),
});

export const MissionsLiveInputSchema = z.object({ id: z.string().min(1) }).strict();
export const MissionsLiveOutputSchema = z.object({
  missionId: z.string(),
  state: MissionStateSchema,
  now: MissionNowLineSchema,
  items: z.array(MissionLiveItemSchema),
  /** The newest 100 mission-level rows, oldest first. */
  feed: z.array(MissionFeedRowSchema),
  /** Changes only when what is shown changes. */
  digest: z.string(),
});
export type MissionsLiveOutput = z.infer<typeof MissionsLiveOutputSchema>;

/** One `/sse/missions/:id/live` frame: the whole live view, sent when its digest changes. */
export const MissionLiveFrameSchema = MissionsLiveOutputSchema.extend({ type: z.literal('live') });
