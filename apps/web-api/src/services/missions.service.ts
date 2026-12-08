import { createHash } from 'node:crypto';
import {
  EthosError,
  type Mission,
  type MissionActor,
  type PersonalityRegistry,
  type Storage,
} from '@ethosagent/types';
import {
  MissionPreflightCheckSchema,
  type MissionsAnswerQuestionInputSchema,
  MissionsAnswerQuestionOutputSchema,
  type MissionsCharterSaveInputSchema,
  MissionsCharterSaveOutputSchema,
  MissionsGetOutputSchema,
  type MissionsIdeaDecideInputSchema,
  MissionsIdeaDecideOutputSchema,
  MissionsLevelOutputSchema,
  type MissionsListInputSchema,
  MissionsListOutputSchema,
  MissionsLiveOutputSchema,
  MissionsPreflightOutputSchema,
  MissionsQuestionsOutputSchema,
  MissionsRedoOutputSchema,
  type MissionsReportsInputSchema,
  MissionsReportsOutputSchema,
  MissionsResumeClassOutputSchema,
  MissionsSettingsOutputSchema,
  type MissionsSettingsSaveBlockSchema,
  MissionsSettingsSaveOutputSchema,
  MissionsStateChangeOutputSchema,
  type MissionsTimelineInputSchema,
  MissionsTimelineOutputSchema,
  MissionsUndoOutputSchema,
} from '@ethosagent/web-contracts';
import {
  createInitiativeSavedProbe,
  createMissionEnvironment,
  LEVEL_LABELS,
  listLocalReports,
  MAX_AVAILABLE_LEVEL,
  type MissionChange,
  type MissionEnvironment,
  type MissionsReadView,
  type MissionsRuntime,
  MODE_LABELS,
  missionErrorOf,
  missionStatusOf,
  moveMissionLevel,
  parseCharter,
  readMissionCharterFile,
  readMissionsSettings,
  readMissionsSettingsSha256,
  redoRefusal,
  resolveMissionRuntime,
  runMissionPreflight,
  saveMissionsSettings,
  undoRefusal,
} from '@ethosagent/wiring';
import { ORPCError } from '@orpc/server';
import type { z } from 'zod';
import { actionRowOf } from './missions-actions';

// The web side of missions (plan missions Task 1.9). Every state change and charter save made here
// is attributed to WEB_ADMIN_ACTOR, a constant: no method takes an actor, and no input schema has
// an `actor` key (web-contracts `.strict()`), so a request body cannot name one. The RPC layer
// (`rpc/missions.ts`) calls in only for the owner's cookie (`requireAdminSession`) or, for the nine
// scoped methods, a bearer key that passed `SCOPE_MAP.missions` (`requireOwnerOrScopedKey`;
// middleware/dual-auth.ts answers 403 for a key without the scope; `charterSave`, widening and the
// other owner-only methods are COOKIE_ONLY there). A key's `answerQuestion` carries `via.keyId`,
// recorded in the decision payload and refused on a `web_only` approval
// (`MissionDecisionService.decide`, pinned by `questions-binding.test.ts` "a bearer key (via)").
// Pause, resume and undo by a key carry `via.keyId` too: it lands in the state-change event's
// `context.via` (`MissionsRuntime.transition` extra) and the undo row's result (`MissionsRuntime.undoAction`
// -> `MissionActionLedger.undo`). Pinned by `__tests__/routes/missions-bearer-via.test.ts`.
// Pinned by `__tests__/routes/missions-rpc.test.ts` ("a body actor is refused").
//
// Reads go through `MissionsRuntime.open()` (a read-only projection) and writes through
// `MissionsRuntime.save` / `transition`, which take `missions.write.lock`; a held lock answers
// 503 DB_BUSY, which clients retry. Nothing here opens a ledger while missions are off and none
// exists (the runtime's own rule).
// Settings: `settingsSave` carries the sha the page read (`settings().sha256`) and a changed block is
// 409 `settings_conflict` (`saveMissionsSettings`, pinned by `missions-rpc-settings.test.ts`). Limitation: a
// caller that omits `expectedSha256` saves last-write-wins on the block.

/** The audit actor for every write this service makes. `web:admin` is an owner id (`isOwnerActor`). */
export const WEB_ADMIN_ACTOR: MissionActor = 'web:admin';

type Out<T extends z.ZodType> = z.infer<T>;
type MissionsConfig = Parameters<typeof createMissionEnvironment>[0]['config'];

export interface MissionsServiceOptions {
  storage: Storage;
  dataDir: string;
  personalities: Pick<PersonalityRegistry, 'get'>;
  /** The runtime of the process hosting the loop, or a standalone one; resolved per call. */
  runtime: () => MissionsRuntime | Promise<MissionsRuntime>;
  config: MissionsConfig;
  secrets: Parameters<typeof createMissionEnvironment>[0]['secrets'];
  /** Test seam: the environment probes. */
  environment?: MissionEnvironment;
  /** Whether this process composed the version planner (`think_ports` preflight); absent: not checked. */
  thinkPortsComposed?: () => Promise<boolean | null>;
}

/** Events a timeline answers when the caller names no limit (the newest N; the contract caps it at 1000). */
export const DEFAULT_TIMELINE_LIMIT = 200;

/** Reports `missions.get` carries: the newest N of the mission. */
export const REPORTS_ON_DETAIL = 20;

/** Ledger actions `missions.get` carries: the newest N of the mission. */
export const ACTIONS_ON_DETAIL = 100;

const notFound = (id: string): ORPCError<'NOT_FOUND', undefined> =>
  new ORPCError('NOT_FOUND', { status: 404, message: `mission "${id}" does not exist` });

const invalid = (reason: string, message: string, extra?: Record<string, unknown>) =>
  new ORPCError('INVALID', {
    status: 422,
    message: `${reason}: ${message}`,
    data: { reason, ...extra },
  });

const busy = (): EthosError =>
  new EthosError({
    code: 'DB_BUSY',
    cause: 'another Ethos process is writing missions (a tick, a save or a state change)',
    action: 'Wait a few seconds and try again.',
  });

/** What a refusal code from the charter service or the state machine is on the wire. */
function refusal(code: string, message: string, extra?: Record<string, unknown>): never {
  switch (code) {
    case 'missions_busy':
      throw busy();
    case 'mission_not_found':
      throw new ORPCError('NOT_FOUND', { status: 404, message: message || code });
    case 'owner_required':
      throw new ORPCError('FORBIDDEN', { status: 403, message: message || code });
    case 'charter_unparseable':
      throw new ORPCError('BAD_REQUEST', {
        status: 400,
        message: `charter_unparseable: ${message}`,
        data: { reason: code },
      });
    case 'charter_conflict':
    case 'widening_needs_confirmation':
    case 'reassign_pending':
    case 'illegal_transition':
    case 'already_answered':
    case 'max_concurrent_reached':
    case 'missions_disabled':
    case 'missions_disposed':
    case 'level_minimum':
    case 'level_unavailable':
    case 'level_above_charter':
    case 'level_above_ceiling':
      throw new ORPCError('CONFLICT', {
        status: 409,
        message: `${code}: ${message}`,
        data: { reason: code, ...extra },
      });
    default:
      throw invalid(code, message, extra);
  }
}

export class MissionsService {
  private readonly env: MissionEnvironment;

  constructor(private readonly opts: MissionsServiceOptions) {
    this.env =
      opts.environment ??
      createMissionEnvironment({
        personalities: opts.personalities,
        config: opts.config,
        secrets: opts.secrets,
        stateDir: opts.dataDir,
        initiativeSaved: createInitiativeSavedProbe({
          storage: opts.storage,
          dataDir: opts.dataDir,
        }),
        ...(opts.thinkPortsComposed !== undefined
          ? { thinkPortsComposed: opts.thinkPortsComposed }
          : {}),
      });
  }

  private async enabled(): Promise<boolean> {
    return (await readMissionsSettings(this.opts.storage, this.opts.dataDir)).enabled === true;
  }

  private summary(
    m: Mission,
    view: MissionsReadView,
    enabled: boolean,
  ): Out<typeof MissionsListOutputSchema>['missions'][number] {
    const level = LEVEL_LABELS[m.level];
    const mode = MODE_LABELS[m.mode];
    const ideasProposed = view.listBacklog(m.id, 'proposed').length;
    const personality = this.opts.personalities.get(m.personalityId);
    return {
      id: m.id,
      personalityId: m.personalityId,
      personalityName: personality?.name ?? null,
      status: missionStatusOf(m, view, { personalityName: personality?.name ?? null, enabled }),
      title: m.title,
      state: m.state,
      level: m.level,
      mode: m.mode,
      levelLabel: level.label,
      levelMeans: level.means,
      modeLabel: mode.label,
      pausedReason: m.pausedReason,
      pausedReasonCode: m.pausedReasonCode,
      stopReason: m.stopReason,
      stopReasonCode: m.stopReasonCode,
      updatedAt: m.updatedAt,
      ideasProposed,
    };
  }

  async list(
    input: z.infer<typeof MissionsListInputSchema>,
  ): Promise<Out<typeof MissionsListOutputSchema>> {
    const enabled = await this.enabled();
    const { view } = await (await this.opts.runtime()).open();
    const rows = view
      .listMissions()
      .filter(
        (m) =>
          (input.personalityId === undefined || m.personalityId === input.personalityId) &&
          (input.state === undefined || m.state === input.state),
      )
      .map((m) => this.summary(m, view, enabled));
    return MissionsListOutputSchema.parse({ enabled, missions: rows });
  }

  async get(id: string): Promise<Out<typeof MissionsGetOutputSchema>> {
    const { view } = await (await this.opts.runtime()).open();
    const m = view.getMission(id);
    if (m === null) throw notFound(id);
    const file = await readMissionCharterFile(this.opts.storage, this.opts.dataDir, m.id);
    const runsOn = await resolveMissionRuntime(this.env.runtime, {
      personalityId: m.personalityId,
      charter: file?.charter ?? null,
    });
    const ideas = view.listBacklog(m.id);
    const reports = view
      .listReports(m.id)
      .sort((a, b) =>
        a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
      )
      .slice(0, REPORTS_ON_DETAIL);
    const actions = view.listActions(m.id);
    const goalTitles = new Map(
      ideas.flatMap((i) => (i.goalId === null ? [] : [[i.goalId, i.title] as const])),
    );
    return MissionsGetOutputSchema.parse({
      mission: this.summary(m, view, await this.enabled()),
      charterYaml: file?.yaml ?? null,
      charter: file?.charter ?? null,
      charterSha256: m.charterSha256,
      charterFileSha256:
        file === null ? null : createHash('sha256').update(file.yaml).digest('hex'),
      runsOn,
      ideas: ideas.map((i) => ({
        id: i.id,
        title: i.title,
        bodyMd: i.bodyMd,
        kind: i.kind,
        state: i.state,
        sourceKind: i.sourceKind,
        rank: i.rank,
        versionId: i.versionId,
      })),
      reports: reports.map((r) => ({
        id: r.id,
        kind: r.kind,
        state: r.state,
        bodyMd: r.bodyMd,
        sentAt: r.sentAt,
        ownerChannel: r.ownerChannel,
        deliveryRef: r.deliveryRef,
        attempts: r.attempts,
      })),
      actions: actions
        .slice()
        .sort((a, b) =>
          a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
        )
        .slice(0, ACTIONS_ON_DETAIL)
        .map((a) => actionRowOf(a, actions, { getEvent: (e) => view.getEvent(e), goalTitles })),
      charterLevel: file?.charter?.level ?? null,
    });
  }

  /**
   * The local inbox for chat (`listLocalReports`). Missions off with no ledger: the runtime's
   * `open()` gives an empty view and creates no db, so this answers `{ reports: [] }`.
   */
  async reports(
    input: z.infer<typeof MissionsReportsInputSchema>,
  ): Promise<Out<typeof MissionsReportsOutputSchema>> {
    const { view } = await (await this.opts.runtime()).open();
    return MissionsReportsOutputSchema.parse({
      reports: listLocalReports(view, {
        personalityId: input.personalityId,
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
    });
  }

  /** The owner adopts or rejects a proposed idea, as `web:admin`, under the write lock. */
  async ideaDecide(
    input: z.infer<typeof MissionsIdeaDecideInputSchema>,
  ): Promise<Out<typeof MissionsIdeaDecideOutputSchema>> {
    const runtime = await this.opts.runtime();
    const { view } = await runtime.open();
    if (view.getMission(input.id) === null) throw notFound(input.id);
    let item: Awaited<ReturnType<MissionsRuntime['decideIdea']>>;
    try {
      item = await runtime.decideIdea(
        input.id,
        input.itemId,
        input.decision,
        WEB_ADMIN_ACTOR,
        input.reason,
      );
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      if (coded.code === 'backlog_item_not_found') {
        throw new ORPCError('NOT_FOUND', { status: 404, message: coded.message || coded.code });
      }
      return refusal(coded.code, coded.message);
    }
    if (item === null) throw busy();
    return MissionsIdeaDecideOutputSchema.parse({ item: { id: item.id, state: item.state } });
  }

  /** The open questions of one mission, as plain labels (`MissionsRuntime.openQuestions`). */
  async questions(id: string): Promise<Out<typeof MissionsQuestionsOutputSchema>> {
    const runtime = await this.opts.runtime();
    const { view } = await runtime.open();
    if (view.getMission(id) === null) throw notFound(id);
    const open = await runtime.openQuestions(id);
    const fyis = await runtime.recentFyis(id);
    const wakes = (await runtime.recentWakes(id)).map(({ wakeupId, ...w }) => ({
      id: wakeupId,
      ...w,
    }));
    return MissionsQuestionsOutputSchema.parse({
      fyis,
      wakes,
      questions: open.map((q) => ({
        id: q.id,
        text: q.text,
        options: q.options.map((o) => o.label),
        ...(q.recommended === undefined ? {} : { recommended: q.recommended }),
        ...(q.parkedItem === undefined ? {} : { parkedItem: q.parkedItem }),
        ...(q.webOnly ? { webOnly: true } : {}),
        ...(q.argsSha === undefined ? {} : { argsSha: q.argsSha }),
        at: q.at,
      })),
    });
  }

  /** The owner answers or skips one question as `web:admin`; the body never names an actor. */
  async answerQuestion(
    input: z.infer<typeof MissionsAnswerQuestionInputSchema>,
    via?: { keyId: string },
  ): Promise<Out<typeof MissionsAnswerQuestionOutputSchema>> {
    const runtime = await this.opts.runtime();
    let result: Awaited<ReturnType<MissionsRuntime['answerQuestion']>>;
    try {
      result = await runtime.answerQuestion({
        questionId: input.questionId,
        option: input.option,
        actor: WEB_ADMIN_ACTOR,
        ...(via === undefined ? {} : { via }),
      });
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refusal(coded.code, coded.message);
    }
    if (result === null) throw busy();
    if (!result.ok) return refusal(result.code, result.code.replaceAll('_', ' '));
    return MissionsAnswerQuestionOutputSchema.parse({
      kind: result.kind,
      ...(result.label === undefined ? {} : { label: result.label }),
    });
  }

  async timeline(
    input: z.infer<typeof MissionsTimelineInputSchema>,
  ): Promise<Out<typeof MissionsTimelineOutputSchema>> {
    const { view } = await (await this.opts.runtime()).open();
    if (view.getMission(input.id) === null) throw notFound(input.id);
    const events = view.listEvents(input.id, {
      limit: input.limit ?? DEFAULT_TIMELINE_LIMIT,
      ...(input.sinceAt !== undefined ? { sinceAt: input.sinceAt } : {}),
    });
    return MissionsTimelineOutputSchema.parse({
      events: events.map((e) => ({
        id: e.id,
        parentId: e.parentId,
        kind: e.kind,
        actor: e.actor,
        at: e.at,
        refStore: e.refStore,
        refId: e.refId,
        redacted: e.redacted,
        payloadJson: e.payloadJson,
      })),
    });
  }

  /**
   * The live view (`MissionsRuntime.liveOf`, plan B2): 404 for a mission that does not exist, and while
   * missions are off (the runtime answers null for both). `/sse/missions/:id/live` polls this.
   */
  async live(id: string): Promise<Out<typeof MissionsLiveOutputSchema>> {
    const live = await (await this.opts.runtime()).liveOf(id);
    if (live === null) throw notFound(id);
    return MissionsLiveOutputSchema.parse(live);
  }

  private async change(
    id: string,
    change: MissionChange,
    via?: { keyId: string },
  ): Promise<Out<typeof MissionsStateChangeOutputSchema>> {
    const runtime = await this.opts.runtime();
    const { view } = await runtime.open();
    if (view.getMission(id) === null) throw notFound(id);
    let moved: Mission | null;
    try {
      moved =
        via === undefined
          ? await runtime.transition(id, change, WEB_ADMIN_ACTOR)
          : await runtime.transition(id, change, WEB_ADMIN_ACTOR, { via });
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refusal(coded.code, coded.message);
    }
    if (moved === null) throw busy();
    return MissionsStateChangeOutputSchema.parse({
      mission: {
        id: moved.id,
        state: moved.state,
        pausedReason: moved.pausedReason,
        stopReason: moved.stopReason,
      },
    });
  }

  /**
   * Reverts one ledger action as `web:admin` through the one undo path (`MissionsRuntime.undoAction`
   * -> `MissionActionLedger.undo`). A refusal is the ledger's code worded by `undoRefusal`:
   * 409 `CONFLICT` with `data.reason` (`irreversible`, `already_undone`, ...), 404 or 403.
   */
  async undo(
    actionId: string,
    via?: { keyId: string },
  ): Promise<Out<typeof MissionsUndoOutputSchema>> {
    const runtime = await this.opts.runtime();
    let r: Awaited<ReturnType<MissionsRuntime['undoAction']>>;
    try {
      r =
        via === undefined
          ? await runtime.undoAction(actionId, WEB_ADMIN_ACTOR)
          : await runtime.undoAction(actionId, WEB_ADMIN_ACTOR, via);
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refusal(coded.code, coded.message);
    }
    if (r === null) throw busy();
    if (!r.ok) {
      const why = undoRefusal(r.code);
      const status = why.kind === 'conflict' ? 409 : why.kind === 'forbidden' ? 403 : 404;
      const code =
        why.kind === 'conflict' ? 'CONFLICT' : why.kind === 'forbidden' ? 'FORBIDDEN' : 'NOT_FOUND';
      throw new ORPCError(code, { status, message: why.message, data: { reason: why.reason } });
    }
    return MissionsUndoOutputSchema.parse({ action: r.action });
  }

  /**
   * Re-applies one undone `git_push` / `git_merge` as `web:admin` through the one redo path
   * (`MissionsRuntime.redoAction` -> `MissionActionLedger.redo`). A refusal is worded by
   * `redoRefusal`: 409 `CONFLICT` with `data.reason`, 404 or 403. The rpc lets only the owner's
   * cookie session reach this (`requireAdminSession`, SCOPE_MAP `redo: COOKIE_ONLY`).
   */
  async redo(actionId: string): Promise<Out<typeof MissionsRedoOutputSchema>> {
    const runtime = await this.opts.runtime();
    let r: Awaited<ReturnType<MissionsRuntime['redoAction']>>;
    try {
      r = await runtime.redoAction(actionId, WEB_ADMIN_ACTOR);
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refusal(coded.code, coded.message);
    }
    if (r === null) throw busy();
    if (!r.ok) {
      const why = redoRefusal(r.code);
      const status = why.kind === 'conflict' ? 409 : why.kind === 'forbidden' ? 403 : 404;
      const code =
        why.kind === 'conflict' ? 'CONFLICT' : why.kind === 'forbidden' ? 'FORBIDDEN' : 'NOT_FOUND';
      throw new ORPCError(code, { status, message: why.message, data: { reason: why.reason } });
    }
    return MissionsRedoOutputSchema.parse({ action: r.action });
  }

  /**
   * Lifts the circuit breaker's pause on one action class as `web:admin`
   * (`MissionsRuntime.resumeClass`). `not_paused` is 409 `CONFLICT` with that reason, an unknown
   * mission 404, a non-owner actor 403. Pinned by `missions-rpc-resume-class.test.ts`.
   */
  async resumeClass(id: string, cls: string): Promise<Out<typeof MissionsResumeClassOutputSchema>> {
    const runtime = await this.opts.runtime();
    let r: Awaited<ReturnType<MissionsRuntime['resumeClass']>>;
    try {
      r = await runtime.resumeClass(id, cls, WEB_ADMIN_ACTOR);
    } catch (err) {
      const coded = missionErrorOf(err);
      if (coded === null) throw err;
      return refusal(coded.code, coded.message);
    }
    if (r === null) throw busy();
    if (!r.ok) {
      if (r.code === 'not_paused') {
        throw new ORPCError('CONFLICT', {
          status: 409,
          message: `not_paused: "${cls}" is not paused`,
          data: { reason: 'not_paused' },
        });
      }
      return refusal(r.code, `"${cls}" was not resumed`);
    }
    return MissionsResumeClassOutputSchema.parse({ id, class: cls, resumed: true });
  }

  /** Raises or lowers the level one step as `web:admin` (`moveMissionLevel`). */
  async moveLevel(
    id: string,
    direction: 'promote' | 'demote',
  ): Promise<Out<typeof MissionsLevelOutputSchema>> {
    const runtime = await this.opts.runtime();
    const moved = await moveMissionLevel(
      { runtime, storage: this.opts.storage, dataDir: this.opts.dataDir },
      id,
      direction,
      WEB_ADMIN_ACTOR,
    );
    if (!moved.ok) {
      if (moved.code === 'mission_not_found') throw notFound(id);
      return refusal(moved.code, moved.message);
    }
    return MissionsLevelOutputSchema.parse({
      mission: { id: moved.id, level: moved.to, from: moved.from },
    });
  }

  /** Confirms a draft: the state machine needs the row's SHA-256 the owner read (`charter_conflict`, 409). */
  activate(
    id: string,
    expectedCharterSha256: string,
  ): Promise<Out<typeof MissionsStateChangeOutputSchema>> {
    return this.change(id, { state: 'active', expectedCharterSha256 });
  }

  pause(
    id: string,
    reason?: string,
    via?: { keyId: string },
  ): Promise<Out<typeof MissionsStateChangeOutputSchema>> {
    return this.change(
      id,
      {
        state: 'paused',
        pausedReason: { code: 'owner_paused', message: reason ?? 'paused from the web' },
      },
      via,
    );
  }

  resume(
    id: string,
    via?: { keyId: string },
  ): Promise<Out<typeof MissionsStateChangeOutputSchema>> {
    return this.change(id, { state: 'active' }, via);
  }

  stop(id: string, reason?: string): Promise<Out<typeof MissionsStateChangeOutputSchema>> {
    return this.change(id, {
      state: 'stopped',
      stopReason: { code: 'owner_stopped', message: reason ?? 'stopped from the web' },
    });
  }

  async charterSave(
    input: z.infer<typeof MissionsCharterSaveInputSchema>,
  ): Promise<Out<typeof MissionsCharterSaveOutputSchema>> {
    const parsed = parseCharter(input.yaml);
    if (!parsed.ok) {
      const first = parsed.issues[0];
      return refusal(first?.code ?? 'invalid', first?.message ?? 'charter is invalid');
    }
    if (parsed.charter.id !== input.id) {
      throw invalid(
        'charter_id_mismatch',
        `the charter is for "${parsed.charter.id}", not "${input.id}"`,
      );
    }
    const result = await (await this.opts.runtime()).save({
      yaml: input.yaml,
      actor: { id: WEB_ADMIN_ACTOR },
      // The legacy `confirm` is reassign + link-elsewhere only; widening has its own flag.
      ...(input.confirmReassign === true || input.confirm === true
        ? { confirmReassign: true }
        : {}),
      ...(input.confirmLinkElsewhere === true || input.confirm === true
        ? { confirmLinkElsewhere: true }
        : {}),
      ...(input.confirmWiden === true ? { confirmWiden: true } : {}),
      ...(input.expectedCharterSha256 !== undefined
        ? { expectedCharterSha256: input.expectedCharterSha256 }
        : {}),
    });
    if (!result.ok) {
      return refusal(result.code, result.message, { checks: result.checks, diff: result.diff });
    }
    const { view } = await (await this.opts.runtime()).open();
    return MissionsCharterSaveOutputSchema.parse({
      mission: this.summary(result.mission, view, await this.enabled()),
      charterSha256: result.charterSha256,
      created: result.created,
      diff: result.diff,
    });
  }

  async settings(): Promise<Out<typeof MissionsSettingsOutputSchema>> {
    return MissionsSettingsOutputSchema.parse({
      settings: await readMissionsSettings(this.opts.storage, this.opts.dataDir),
      sha256: await readMissionsSettingsSha256(this.opts.storage, this.opts.dataDir),
      levels: ([0, 1, 2, 3, 4] as const).map((level) => ({ level, ...LEVEL_LABELS[level] })),
      maxAvailableLevel: MAX_AVAILABLE_LEVEL,
      modes: (['standard', 'yolo'] as const).map((mode) => ({ mode, ...MODE_LABELS[mode] })),
    });
  }

  async settingsSave(
    block: z.infer<typeof MissionsSettingsSaveBlockSchema>,
    expectedSha256?: string,
  ): Promise<Out<typeof MissionsSettingsSaveOutputSchema>> {
    const raw: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(block)) if (value !== null) raw[key] = value;
    const saved = await saveMissionsSettings(
      this.opts.storage,
      this.opts.dataDir,
      raw,
      expectedSha256 === undefined ? {} : { expectedSha256 },
    );
    if (!saved.ok) {
      if (saved.busy === true) throw busy();
      if (saved.conflict === true) {
        throw new ORPCError('CONFLICT', {
          status: 409,
          message: `settings_conflict: ${saved.error}; reload the page and apply the change again`,
          data: { reason: 'settings_conflict' },
        });
      }
      throw invalid('settings_invalid', saved.error);
    }
    return MissionsSettingsSaveOutputSchema.parse({
      ok: true,
      settings: saved.settings,
      sha256: saved.sha256,
    });
  }

  async preflight(yaml: string): Promise<Out<typeof MissionsPreflightOutputSchema>> {
    const result = await runMissionPreflight({
      storage: this.opts.storage,
      dataDir: this.opts.dataDir,
      env: this.env,
      yaml,
    });
    const schema = result.checks.find((c) => c.id === 'schema');
    if (schema?.status === 'fail' && schema.code === 'charter_unparseable') {
      return refusal('charter_unparseable', schema.message ?? 'the charter is not valid YAML');
    }
    return MissionsPreflightOutputSchema.parse({
      ok: result.ok,
      checks: result.checks.map((c) => MissionPreflightCheckSchema.parse(c)),
    });
  }
}
