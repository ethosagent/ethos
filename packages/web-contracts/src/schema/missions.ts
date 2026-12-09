import { z } from 'zod';
import { flattenObjectKeys } from './initiatives';

// ---------------------------------------------------------------------------
// Missions wire contracts (plan/phases/missions.md, Task 1.9).
//
// web-contracts must not import extensions/mission-runner, so the shapes are redefined here in Zod,
// `.strict()` on every INPUT: an unknown key is a 400, and in particular there is no `actor` field
// anywhere. Who is acting is decided by the server from the session (`web:admin` for the owner
// cookie, never from the body); `apps/web-api/src/__tests__/routes/missions-rpc.test.ts` pins that
// a body-supplied actor is refused. Sources of truth these mirror:
//   state, level, mode  -> packages/types/src/mission.ts
//   preflight checks    -> extensions/mission-runner/src/preflight.ts (PreflightCheck)
//   settings            -> packages/types/src/constitution.ts `missions` + CONSTITUTION_MISSIONS_KEYS
//   charter keys        -> extensions/mission-runner/src/charter.ts MissionCharterSchema
// Drift of the key lists is pinned by packages/wiring/src/__tests__/mission-contract-drift.test.ts.
// ---------------------------------------------------------------------------

export const MissionStateSchema = z.enum(['draft', 'active', 'paused', 'stopped', 'ended']);
export const MissionLevelSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export const MissionModeSchema = z.enum(['standard', 'yolo']);

const nonNegative = z.number().finite().nonnegative();

/**
 * The one sentence and the one primary verb for a mission (`renderMissionStatus`,
 * extensions/mission-runner/src/tell/status.ts). The server computes it; every surface renders it
 * as is. `verb` is null for a row with no button. Pinned by `mission-contract-drift.test.ts`.
 */
export const MISSION_STATUS_VERBS = [
  'New mission',
  'Start',
  'Review ideas',
  'Pause',
  'Answer',
  'Resume',
  'Open settings',
  'Review',
  'Undo last',
  'Pick a personality',
] as const;
/**
 * `pausedClasses`: the action classes the circuit breaker paused (`pausedClassesOf`), present only
 * while there are some. Each is lifted with `missions.resumeClass`, so a pause never depends on a
 * chat card still being on screen.
 */
export const MissionPausedClassSchema = z.object({
  class: z.string(),
  label: z.string(),
  failures: z.number().int().nonnegative(),
});
export const MissionStatusSchema = z.object({
  sentence: z.string(),
  verb: z.enum(MISSION_STATUS_VERBS).nullable(),
  pausedClasses: z.array(MissionPausedClassSchema).optional(),
  /** What stops the mission now and what to do (`noteBlocked`); already folded into `sentence`, present so a surface can style it. */
  blocked: z.object({ code: z.string(), sentence: z.string(), fix: z.string() }).optional(),
});
export type MissionStatus = z.infer<typeof MissionStatusSchema>;

/** One row of the list and the head of the detail. The words are the server's (`LEVEL_LABELS`), so no surface invents its own. */
export const MissionSummarySchema = z.object({
  id: z.string(),
  personalityId: z.string(),
  /** The personality's display name; null when it is missing or disabled. */
  personalityName: z.string().nullable(),
  title: z.string(),
  state: MissionStateSchema,
  level: MissionLevelSchema,
  mode: MissionModeSchema,
  /** "Plans only", "Opens pull requests", ... never `L0`. */
  levelLabel: z.string(),
  levelMeans: z.string(),
  /** "Asks you" or "Decides without asking". */
  modeLabel: z.string(),
  pausedReason: z.string().nullable(),
  /** Why it paused, as a code (`owner_paused`, `charter_changed_outside_service`, ...). */
  pausedReasonCode: z.string().nullable(),
  stopReason: z.string().nullable(),
  stopReasonCode: z.string().nullable(),
  updatedAt: z.string(),
  /** Ideas waiting for the owner's review. */
  ideasProposed: z.number().int().nonnegative(),
  status: MissionStatusSchema,
});
export type MissionSummary = z.infer<typeof MissionSummarySchema>;

// -- reads --------------------------------------------------------------------

export const MissionsListInputSchema = z
  .object({ personalityId: z.string().min(1).optional(), state: MissionStateSchema.optional() })
  .strict();
export const MissionsListOutputSchema = z.object({
  /** `missions.enabled` in the constitution: false is the kill switch ("Missions are off."). */
  enabled: z.boolean(),
  missions: z.array(MissionSummarySchema),
});

export const MissionRunsOnSchema = z.object({
  model: z
    .object({
      model: z.string(),
      provider: z.string().nullable(),
      from: z.string(),
      inherited: z.boolean(),
    })
    .nullable(),
  sandbox: z.object({
    provider: z.string().nullable(),
    source: z.enum(['charter', 'machine default', 'none']),
  }),
  codingAgent: z.object({ name: z.string(), source: z.enum(['charter', 'machine default']) }),
  judge: z.object({ alias: z.string(), family: z.string() }).nullable(),
  /** The charter's `grant.git.remote`, where the code lands; null (or absent) with no git grant. */
  codeAt: z.string().nullable().optional(),
  /** The charter's `workspace.folder`: the host folder the box mounts live; null (or absent) when unset. */
  codeFolder: z.string().nullable().optional(),
  /** The docker box's network (G-MSN-WSNET) and whether the charter said so; null (or absent) for any other provider. */
  network: z
    .object({ value: z.enum(['none', 'open']), source: z.enum(['charter', 'default']) })
    .nullable()
    .optional(),
  /** The whole "Runs on" line, as `ethos missions show` prints it. */
  line: z.string(),
});

export const MissionIdeaSchema = z.object({
  id: z.string(),
  title: z.string(),
  bodyMd: z.string(),
  kind: z.enum(['code', 'other']),
  state: z.enum(['proposed', 'adopted', 'rejected', 'parked', 'in_goal', 'done', 'failed']),
  sourceKind: z.enum(['brief', 'discovery', 'premortem', 'event', 'owner', 'plan']),
  rank: z.number(),
  versionId: z.string().nullable(),
});

/** One report row as the detail page and `missions export` show it. */
export const MissionReportKindSchema = z.enum(['daily', 'milestone', 'retro', 'fyi', 'question']);
export const MissionReportRowSchema = z.object({
  id: z.string(),
  kind: MissionReportKindSchema,
  state: z.enum(['composed', 'sent', 'skipped_empty', 'owed', 'failed']),
  bodyMd: z.string().nullable(),
  sentAt: z.string().nullable(),
  ownerChannel: z.string().nullable(),
  deliveryRef: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
});
export type MissionReportRow = z.infer<typeof MissionReportRowSchema>;

/**
 * One ledger action as the Actions tab shows it (newest first, at most `ACTIONS_ON_DETAIL`).
 * `undoable` is the server's answer: reversible, `done`, not itself an undo. Undo is `missions.undo`.
 */
export const MissionActionRowSchema = z.object({
  id: z.string(),
  class: z.string(),
  target: z.string(),
  state: z.enum(['intent', 'done', 'failed', 'undone', 'undo_failed', 'unresolved']),
  parentActionId: z.string().nullable(),
  undoable: z.boolean(),
  createdAt: z.string(),
  /** The ledger row's tool (`git_push`, `undo`, `redo`, ...): a `redo` row re-applied `parentActionId`. */
  toolName: z.string().optional(),
  /** Who recorded it: the intent event's actor (`mission:<id>`, `web:admin`, `cli`, ...); null when unknown. */
  actor: z.string().nullable().optional(),
  /** The title of the backlog item whose goal made it; null when the row has no goal. */
  goalTitle: z.string().nullable().optional(),
  /** From the recorded recipe: the branch pushed or moved, the commit it landed, and a merge's previous head (all-zero: empty). */
  branch: z.string().nullable().optional(),
  sha: z.string().nullable().optional(),
  fromSha: z.string().nullable().optional(),
  /** The server's hint for Redo (`missions.redo`): an undone `git_push` / `git_merge` with no open or done redo. */
  redoable: z.boolean().optional(),
});
export type MissionActionRow = z.infer<typeof MissionActionRowSchema>;

export const MissionsGetInputSchema = z.object({ id: z.string().min(1) }).strict();
export const MissionsGetOutputSchema = z.object({
  mission: MissionSummarySchema,
  /** The charter file as saved; null when it is missing. */
  charterYaml: z.string().nullable(),
  /** The charter parsed (defaults applied) for the editor's controls; null when the file is missing or invalid. */
  charter: z.record(z.string(), z.unknown()).nullable(),
  /** The SHA-256 the mission row carries. `missions.activate` sends it back. */
  charterSha256: z.string(),
  /**
   * The SHA-256 of `charterYaml` exactly as read here (null when the file is missing). It differs
   * from `charterSha256` after the file was edited by hand. The editor sends it as
   * `expectedCharterSha256` on `charterSave`.
   */
  charterFileSha256: z.string().nullable(),
  runsOn: MissionRunsOnSchema,
  ideas: z.array(MissionIdeaSchema),
  /** The newest 20 reports of this mission, newest first, any channel and state. */
  reports: z.array(MissionReportRowSchema),
  /** The newest 100 ledger actions of this mission, newest first. */
  actions: z.array(MissionActionRowSchema),
  /**
   * The charter file's own level (null when the file is missing or invalid). A row below it was
   * demoted; `missions.promote` raises the row back, one step, and never above this.
   */
  charterLevel: MissionLevelSchema.nullable(),
});

export const MissionsTimelineInputSchema = z
  .object({
    id: z.string().min(1),
    /** The newest N events, oldest first. The server defaults to 200 and allows up to 1000. */
    limit: z.number().int().positive().max(1000).optional(),
    sinceAt: z.string().min(1).optional(),
  })
  .strict();
export const MissionTimelineEventSchema = z.object({
  id: z.string(),
  /** The event this one follows from; the chain is the lineage. */
  parentId: z.string().nullable(),
  kind: z.string(),
  /** Who did it: `owner:*`, `web:admin`, `cli`, `mission:*`, `reviewer`, `system`. */
  actor: z.string(),
  at: z.string(),
  refStore: z.string().nullable(),
  refId: z.string().nullable(),
  redacted: z.boolean(),
  /** The stored payload as JSON text (already redacted by the audit). */
  payloadJson: z.string(),
});
export const MissionsTimelineOutputSchema = z.object({
  events: z.array(MissionTimelineEventSchema),
});

// -- local inbox ----------------------------------------------------------------

/**
 * The reports a personality left for the owner on the `local` channel, for chat to show under the
 * conversation (`listLocalReports`, extensions/mission-runner/src/tell/local-inbox.ts). `since` is
 * exclusive. 200 `{ reports: [] }` while missions are off. Nothing here enters a session.
 */
export const MissionsReportsInputSchema = z
  .object({
    personalityId: z.string().min(1),
    since: z.string().datetime().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();
export const MissionLocalReportSchema = z.object({
  id: z.string(),
  missionId: z.string(),
  missionTitle: z.string(),
  kind: MissionReportKindSchema,
  bodyMd: z.string(),
  sentAt: z.string(),
});
export type MissionLocalReport = z.infer<typeof MissionLocalReportSchema>;
export const MissionsReportsOutputSchema = z.object({ reports: z.array(MissionLocalReportSchema) });

// -- controls -----------------------------------------------------------------

/** What a state change answers: enough for a page to redraw its head. */
export const MissionStateChangeSchema = z.object({
  id: z.string(),
  state: MissionStateSchema,
  pausedReason: z.string().nullable(),
  stopReason: z.string().nullable(),
});
export const MissionsStateChangeOutputSchema = z.object({ mission: MissionStateChangeSchema });

export const MissionsPauseInputSchema = z
  .object({ id: z.string().min(1), reason: z.string().min(1).max(500).optional() })
  .strict();
export const MissionsResumeInputSchema = z.object({ id: z.string().min(1) }).strict();
/**
 * Undo one ledger action as the owner (`MissionsRuntime.undoAction`, actor `web:admin`). The answer
 * is the new `undo` row. 409 `CONFLICT` with `data.reason`: `irreversible`, `already_undone`,
 * `not_done`, `undo_failed`, `guard_refused`; 404 for an unknown action.
 */
export const MissionsUndoInputSchema = z.object({ actionId: z.string().min(1) }).strict();
export const MissionsUndoOutputSchema = z.object({
  action: z.object({
    id: z.string(),
    class: z.string(),
    parentActionId: z.string().nullable(),
    state: MissionActionRowSchema.shape.state,
  }),
});
/**
 * Redo one undone `git_push` / `git_merge` as the owner (`MissionsRuntime.redoAction`, actor
 * `web:admin`, owner cookie only). The answer is the new redo row. 409 `CONFLICT` with `data.reason`
 * (`not_undone`, `not_verified`, `not_fast_forward`, `already_redone`, ...); 404 for an unknown action.
 */
export const MissionsRedoInputSchema = z.object({ actionId: z.string().min(1) }).strict();
export const MissionsRedoOutputSchema = MissionsUndoOutputSchema;
/**
 * Lift the circuit breaker's pause on one action class as the owner (`MissionsRuntime.resumeClass`,
 * actor `web:admin`). 409 `CONFLICT` with `data.reason` `not_paused` when the class is not paused,
 * 404 for an unknown mission, 403 for a non-owner session.
 */
export const MissionsResumeClassInputSchema = z
  .object({ id: z.string().min(1), class: z.string().min(1) })
  .strict();
export const MissionsResumeClassOutputSchema = z.object({
  id: z.string(),
  class: z.string(),
  resumed: z.literal(true),
});
/**
 * Move the level one step as the owner (`moveMissionLevel`). 409 `CONFLICT` with `data.reason`:
 * `level_minimum`, `level_unavailable` (above what this release runs), `level_above_charter`
 * (the charter file asks for no more: edit the charter), `level_above_ceiling`.
 */
export const MissionsLevelInputSchema = z.object({ id: z.string().min(1) }).strict();
export const MissionsLevelOutputSchema = z.object({
  mission: z.object({ id: z.string(), level: MissionLevelSchema, from: MissionLevelSchema }),
});
/**
 * Confirm a draft: `expectedCharterSha256` is the row's `charterSha256` from `missions.get`, so the
 * owner starts the charter they read. Another value is 409 `charter_conflict`.
 */
export const MissionsActivateInputSchema = z
  .object({ id: z.string().min(1), expectedCharterSha256: z.string().min(1) })
  .strict();
/**
 * The owner adopts or rejects one proposed idea, or retries a failed one (`MissionsRuntime.decideIdea`).
 * 404 for an unknown mission or item, 409 `illegal_transition` when the item is not `proposed`
 * (`retry`: not `failed`) or the mission is terminal. The actor is `web:admin`, never read from the body.
 */
export const MissionsIdeaDecideInputSchema = z
  .object({
    id: z.string().min(1),
    itemId: z.string().min(1),
    decision: z.enum(['adopt', 'reject', 'retry']),
    reason: z.string().min(1).max(500).optional(),
  })
  .strict();
export const MissionsIdeaDecideOutputSchema = z.object({
  item: z.object({ id: z.string(), state: MissionIdeaSchema.shape.state }),
});
/**
 * The open questions of a mission (`MissionsRuntime.openQuestions`): what the owner is asked and the
 * options, as plain labels. Reads only.
 */
export const MissionsQuestionsInputSchema = z.object({ id: z.string().min(1) }).strict();
export const MissionsQuestionsOutputSchema = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      options: z.array(z.string()),
      recommended: z.number().int().nonnegative().optional(),
      /** The item that waits, so the page can say the rest continues. */
      parkedItem: z.string().optional(),
      /** Too long for a chat card: it can be approved only here (or in the CLI), where the text is whole. */
      webOnly: z.boolean().optional(),
      /** The first 12 characters of the hash of the call's arguments, for a tool approval. */
      argsSha: z.string().optional(),
      at: z.string(),
    }),
  ),
  /** What the mission decided for the owner (YOLO), newest first; `answerQuestion` with another option overrides it. */
  fyis: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      decided: z.string(),
      options: z.array(z.string()),
      decidedIndex: z.number().int().nonnegative().nullable(),
      overridden: z.boolean(),
      at: z.string(),
    }),
  ),
  /**
   * The mission's latest wake-ups, newest first (Task 4.6): why each fired or was refused. Read-only:
   * an event is reported by the sender (webhook, watcher, `ethos missions event`), not by the owner.
   */
  wakes: z
    .array(
      z.object({
        id: z.string(),
        state: z.enum(['pending', 'fired', 'refused']),
        source: z.enum(['cron', 'event', 'self']),
        reason: z.string(),
        eventRef: z.string().nullable(),
        /** The budget refusal code, set on a `refused` wake. */
        refusal: z.string().optional(),
        at: z.string(),
      }),
    )
    .optional(),
});
/**
 * The owner answers one question by option index, or skips it. 409 `already_answered`, 422
 * `bad_option`. The actor is `web:admin`, never read from the body (no `actor` key; `.strict()`).
 */
export const MissionsAnswerQuestionInputSchema = z
  .object({
    questionId: z.string().min(1),
    option: z.union([z.number().int().nonnegative(), z.literal('skip')]),
  })
  .strict();
export const MissionsAnswerQuestionOutputSchema = z.object({
  kind: z.enum(['answered', 'skipped', 'overridden']),
  label: z.string().optional(),
});
export const MissionsStopInputSchema = z
  .object({ id: z.string().min(1), reason: z.string().min(1).max(500).optional() })
  .strict();

export const MissionsCharterSaveInputSchema = z
  .object({
    id: z.string().min(1),
    yaml: z.string().min(1),
    /**
     * Legacy single flag: confirms a reassign AND taking an initiative another mission holds. It does
     * NOT confirm a widening (`confirmWiden` does), so an old client cannot widen by accident.
     */
    confirm: z.boolean().optional(),
    /** The owner confirms a save that widens what the mission may do; without it: 409 `widening_needs_confirmation` with the diff. */
    confirmWiden: z.boolean().optional(),
    /** The owner confirms moving the mission to another personality. */
    confirmReassign: z.boolean().optional(),
    /** The owner confirms taking an initiative another mission holds. */
    confirmLinkElsewhere: z.boolean().optional(),
    /** Refuse with 409 `charter_conflict` when the saved file has another SHA-256 (`charterFileSha256`). */
    expectedCharterSha256: z.string().min(1).optional(),
  })
  .strict();
/** What a save changes, in rows an owner reads before confirming (D16). */
export const MissionCharterDiffSchema = z.object({
  /** The machine list of what widened; empty for a pure narrowing. */
  widens: z.array(z.string()),
  rows: z.array(z.object({ label: z.string(), before: z.string(), after: z.string() })),
  /** Irreversible classes the mission still has to ask about. */
  stillAsks: z.array(z.string()),
});
export type MissionCharterDiff = z.infer<typeof MissionCharterDiffSchema>;
/** The `data` of the 409 `charterSave` answers when a widening was not confirmed. */
export const MissionWidenRefusalSchema = z.object({
  reason: z.literal('widening_needs_confirmation'),
  diff: MissionCharterDiffSchema,
});
export const MissionsCharterSaveOutputSchema = z.object({
  mission: MissionSummarySchema,
  charterSha256: z.string(),
  created: z.boolean(),
  diff: MissionCharterDiffSchema,
});

// -- preflight ("Check setup") --------------------------------------------------

export const MissionPreflightCheckSchema = z.object({
  id: z.enum([
    'schema',
    'personality',
    'llm_key',
    'judge_family',
    'judge_model',
    'sandbox_provider',
    'coding_agent',
    'local_deploy',
    'owner_channel',
    'initiative',
    'verifier_mode',
    'workloads',
    'git_remote',
    'merge_path',
    'check_image',
    'think_ports',
    'network',
    'workspace_folder',
    'workspace_folder_live',
    'workspace_network',
    'workspace_network_open',
  ]),
  /** `skipped`: this host could not honestly run the check; `message` says why. */
  status: z.enum(['pass', 'fail', 'warn', 'skipped']),
  code: z.string().optional(),
  message: z.string().optional(),
  fix: z.string().optional(),
});
export type MissionPreflightCheck = z.infer<typeof MissionPreflightCheckSchema>;
export const MissionsPreflightInputSchema = z.object({ charterYaml: z.string().min(1) }).strict();
/** 200 even when a check fails: `ok` is false then. An unparseable charter is a 400 `charter_unparseable`. */
export const MissionsPreflightOutputSchema = z.object({
  ok: z.boolean(),
  checks: z.array(MissionPreflightCheckSchema),
});

// -- Settings → Missions (constitution `missions` block) ------------------------

export const MissionsSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    allowYolo: z.boolean().optional(),
    maxUsdPerDay: nonNegative.optional(),
    maxConcurrent: z.number().int().nonnegative().optional(),
    maxLevel: MissionLevelSchema.optional(),
  })
  .strict();
export type MissionsSettings = z.infer<typeof MissionsSettingsSchema>;
export const MissionsSettingsOutputSchema = z.object({
  settings: MissionsSettingsSchema,
  /** SHA-256 of the block on disk: send it back as `expectedSha256` so a stale page cannot overwrite a newer save. */
  sha256: z.string(),
  /** The five levels in the server's words, for the ceiling's choices. */
  levels: z.array(z.object({ level: MissionLevelSchema, label: z.string(), means: z.string() })),
  /**
   * The highest level this release lets a mission have (`MAX_AVAILABLE_LEVEL`, enforced by the
   * charter check as `level_unavailable`). A level above it is shown but not selectable.
   */
  maxAvailableLevel: MissionLevelSchema,
  /** Who decides, in the server's words. */
  modes: z.array(z.object({ mode: MissionModeSchema, label: z.string(), means: z.string() })),
});

/**
 * Save body: every key is required, so a partial body cannot silently drop an operator ceiling.
 * `null` means "no ceiling" (the service removes it before validating).
 */
export const MissionsSettingsSaveBlockSchema = z
  .object({
    enabled: z.boolean(),
    allowYolo: z.boolean(),
    maxUsdPerDay: nonNegative.nullable(),
    maxConcurrent: z.number().int().nonnegative().nullable(),
    maxLevel: MissionLevelSchema.nullable(),
  })
  .strict();
export type MissionsSettingsSaveBlock = z.infer<typeof MissionsSettingsSaveBlockSchema>;
export const MissionsSettingsSaveInputSchema = z
  .object({
    settings: MissionsSettingsSaveBlockSchema,
    /**
     * `sha256` from `missions.settings`; the save is 409 `settings_conflict` when the block changed.
     * Optional on the wire (additive); the Settings pane and the CLI always send it, and a caller
     * that omits it saves last-write-wins.
     */
    expectedSha256: z.string().min(1).optional(),
  })
  .strict();
export const MissionsSettingsSaveOutputSchema = z.object({
  ok: z.literal(true),
  settings: MissionsSettingsSchema,
  sha256: z.string(),
});

// -- Key lists the parity test and the drift test read --------------------------

/** One key per Settings → Missions control (`missions-parity.test.ts`). */
export const MISSIONS_SETTINGS_FIELD_KEYS: readonly string[] =
  flattenObjectKeys(MissionsSettingsSchema);

/**
 * Every control key of `charter.yaml`, dotted: scalars and arrays at the top level, and one level
 * into each top-level object (`north_star`, `workspace`, `grant`, `cadence`, `self_schedule`,
 * `stop`, `breaker`, `delivery`); anything deeper (a `grant.deploy` list, `grant.network`) is one
 * key, edited as a block. The web charter
 * editor has a control for each (`apps/web/src/features/missions/controls.ts`). Drift against
 * `MissionCharterSchema`: `mission-contract-drift.test.ts`.
 */
export const MISSION_CHARTER_FIELD_KEYS: readonly string[] = [
  'id',
  'title',
  'personality',
  'outcome',
  'north_star.metric',
  'north_star.target',
  'level',
  'mode',
  'workspace.provider',
  'workspace.coding_agent',
  'workspace.folder',
  'workspace.network',
  'versions',
  'initiatives',
  'grant.github',
  'grant.git',
  'grant.deploy',
  'grant.services',
  'grant.spend',
  'grant.hardline_allowed',
  'grant.network',
  'cadence.report',
  'cadence.milestone',
  'cadence.retro',
  'cadence.timezone',
  'triggers',
  'canary.health_url',
  'canary.window_seconds',
  'canary.interval_seconds',
  'self_schedule.max_pending',
  'stop.ends_on',
  'stop.plateau_days',
  'breaker.failed_deploys_24h',
  'breaker.reverts_24h',
  'delivery.owner_channel',
];

/** The P1 CLI verbs (`apps/ethos/src/commands/missions.ts`); the web has a control for each. */
export const MISSION_CLI_VERBS: readonly string[] = [
  'list',
  'show',
  'watch',
  'pause',
  'activate',
  'resume',
  'stop',
  'trace',
  'export',
  'settings',
  'preflight',
  'save',
  'idea',
  'questions',
  'answer',
  'undo',
  'redo',
  'promote',
  'demote',
  'resume-class',
  'event',
];
