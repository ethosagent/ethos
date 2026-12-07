import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database, { migrate } from '@ethosagent/sqlite';
import type {
  BacklogItem,
  BacklogState,
  Milestone,
  MilestoneResult,
  MilestoneState,
  Mission,
  MissionAction,
  MissionActionState,
  MissionDaySpend,
  MissionEvent,
  MissionEventKind,
  MissionReport,
  MissionReportClaim,
  MissionReportKind,
  MissionReportSettle,
  MissionReservation,
  MissionState,
  MissionStore,
  MissionVersion,
  MissionVersionState,
  MissionWakeup,
  MissionWakeupState,
  NewBacklogItem,
  NewBudgetReservation,
  NewMilestone,
  NewMission,
  NewMissionAction,
  NewMissionEvent,
  NewMissionReport,
  NewMissionVersion,
  NewMissionWakeup,
  ReserveBudgetResult,
} from '@ethosagent/types';
import { selectMilestone, selectMilestones, updateMilestoneResult } from './milestones';
import { claimReportRow, insertReportRow, selectReport, settleReportRow } from './reports';
import {
  DAY,
  finiteNonNegative,
  releaseReservationRow,
  reserveBudgetRow,
  selectReservation,
  settleReservationRow,
  sumReservations,
} from './reservations';
import {
  ACTION_COLS,
  type ActionDbRow,
  BACKLOG_COLS,
  EVENT_COLS,
  type EventDbRow,
  MISSION_COLS,
  REPORT_COLS,
  RESERVATION_COLS,
  toAction,
  toEvent,
  VERSION_COLS,
  WAKEUP_COLS,
} from './rows';
import {
  BASELINE_SCHEMA,
  BASELINE_TABLES,
  MISSION_STORE_SCHEMA_VERSION,
  migrateActionsV3,
  REPORTS_V2_MIGRATION,
} from './schema';

export interface SQLiteMissionStoreOptions {
  /** Clock, epoch ms. */
  now?: () => number;
  /** How long a write waits for another handle's lock before failing (default 5000). */
  busyTimeoutMs?: number;
  /**
   * Does this pid exist on this host (default `kill(pid, 0)`)? Used only to tell whether the process
   * that recorded an `intent` is gone. Limitation: a pid from another container or PID namespace is
   * meaningless here; such an intent is reconciled by heartbeat age instead (`MissionActionLedger.reconcile`).
   */
  isPidAlive?: (pid: number) => boolean;
}

/** `<dataDir>/missions.db`. */
export function missionsDbPath(dataDir: string): string {
  return join(dataDir, 'missions.db');
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function userVersion(db: Database.Database): number {
  return (db.pragma('user_version') as Array<{ user_version: number }>)[0]?.user_version ?? 0;
}

/** Mission patch columns, in the order the UPDATE sets them. */
const MISSION_PATCH_COLS = {
  personalityId: 'personality_id',
  title: 'title',
  charterSha256: 'charter_sha256',
  grantVersion: 'grant_version',
  level: 'level',
  mode: 'mode',
  state: 'state',
  pausedReason: 'paused_reason',
  pausedReasonCode: 'paused_reason_code',
  stopReason: 'stop_reason',
  stopReasonCode: 'stop_reason_code',
} as const;

/**
 * SQLite mission ledger (`<dataDir>/missions.db`). One file, STRICT tables,
 * `synchronous = FULL`: the action ledger and the audit trail break a guarantee
 * if a commit is lost (pinned by `mission-store-durability.test.ts`;
 * .claude/rules/sqlite-durability.md). `mission_events` refuses UPDATE and
 * DELETE and a locked version spec refuses change, both by trigger (schema.ts).
 * Every ordered read tie-breaks on rowid.
 */
export class SQLiteMissionStore implements MissionStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly isPidAlive: (pid: number) => boolean;
  /** Who took a hold or recorded an intent on this handle: `process.pid` and a token fresh at every open. */
  private readonly holderToken = randomUUID();

  constructor(dbPath: string, opts: SQLiteMissionStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.isPidAlive = opts.isPidAlive ?? pidAlive;
    // mkdir -p the parent: the same raw-fs carve-out the other SQLite stores use
    // (.claude/rules/fs-carveouts-sqlite.md). `:memory:` has no parent.
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(opts.busyTimeoutMs ?? 5000))}`);
    migrate(this.db, {
      name: 'mission-store',
      targetVersion: MISSION_STORE_SCHEMA_VERSION,
      // A fresh db gets the v3 triggers with its tables; an existing one gets them only inside the v3
      // migration transaction (schema.ts, V3_OBJECTS), so a failed or rolled-back migration leaves it v2-clean.
      baseline: userVersion(this.db) === 0 ? BASELINE_SCHEMA : BASELINE_TABLES,
      migrations: { 2: (db) => db.exec(REPORTS_V2_MIGRATION), 3: (db) => migrateActionsV3(db) },
    });
  }

  close(): void {
    this.db.close();
  }

  /** One `BEGIN IMMEDIATE` transaction; calls on this handle inside `fn` join it (savepoints). */
  atomic<T>(fn: () => T): T {
    return this.write(fn);
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private write<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  private select<T>(
    cols: string,
    table: string,
    where: string,
    params: unknown[],
    order: string,
  ): T[] {
    const sql = `SELECT ${cols} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order}, rowid`;
    return this.db.prepare(sql).all(...params) as T[];
  }

  private selectOne<T>(cols: string, table: string, where: string, params: unknown[]): T | null {
    const row = this.db.prepare(`SELECT ${cols} FROM ${table} WHERE ${where}`).get(...params);
    return row === undefined ? null : (row as T);
  }

  // ---- missions ----------------------------------------------------------

  insertMission(i: NewMission): Mission {
    // A mission is born `draft` (the type says so; this is the run-time enforcer). Every later
    // move is `MissionStateMachine`'s.
    if (i.state !== undefined && i.state !== 'draft') {
      throw new Error(
        `insert_state_invalid: a mission is inserted as draft, not "${String(i.state)}"`,
      );
    }
    const at = this.iso();
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO missions (id, personality_id, title, charter_path, charter_sha256, grant_version,
             level, mode, state, trace_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          i.id,
          i.personalityId,
          i.title,
          i.charterPath,
          i.charterSha256,
          i.grantVersion ?? 1,
          i.level,
          i.mode,
          'draft',
          i.traceId,
          at,
          at,
        ),
    );
    return this.requireMission(i.id);
  }

  getMission(id: string): Mission | null {
    return this.selectOne<Mission>(MISSION_COLS, 'missions', 'id = ?', [id]);
  }

  private requireMission(id: string): Mission {
    const m = this.getMission(id);
    if (!m) throw new Error(`mission not found: ${id}`);
    return m;
  }

  listMissions(filter: { state?: MissionState; personalityId?: string } = {}): Mission[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.state) {
      where.push('state = ?');
      params.push(filter.state);
    }
    if (filter.personalityId) {
      where.push('personality_id = ?');
      params.push(filter.personalityId);
    }
    return this.select<Mission>(
      MISSION_COLS,
      'missions',
      where.join(' AND '),
      params,
      'created_at',
    );
  }

  updateMission(
    id: string,
    patch: Parameters<MissionStore['updateMission']>[1],
    guard?: { charterSha256: string },
  ): Mission | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, col] of Object.entries(MISSION_PATCH_COLS)) {
      const value = Reflect.get(patch, key);
      if (value === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(value);
    }
    if (sets.length > 0) {
      // Compare-and-set: with a guard the row changes only while its charter SHA-256 is still the
      // one the caller read (pinned by `mission-update-guard.test.ts`, "updateMission guard").
      const where = guard === undefined ? 'id = ?' : 'id = ? AND charter_sha256 IS ?';
      const args = guard === undefined ? [id] : [id, guard.charterSha256];
      const changes = this.write(
        () =>
          this.db
            .prepare(`UPDATE missions SET ${sets.join(', ')}, updated_at = ? WHERE ${where}`)
            .run(...params, this.iso(), ...args).changes,
      );
      if (guard !== undefined && changes === 0) return null;
    } else if (guard !== undefined && this.getMission(id)?.charterSha256 !== guard.charterSha256) {
      // An empty patch is still compare-and-set: a stale guard is a refusal, not a silent success.
      return null;
    }
    return this.getMission(id);
  }

  // ---- versions ----------------------------------------------------------

  insertVersion(i: NewMissionVersion): MissionVersion {
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO mission_versions (mission_id, version_id, ordinal, title, done_when_md, state)
           VALUES (?,?,?,?,?,'draft')`,
        )
        .run(i.missionId, i.versionId, i.ordinal, i.title, i.doneWhenMd),
    );
    return this.requireVersion(i.missionId, i.versionId);
  }

  getVersion(missionId: string, versionId: string): MissionVersion | null {
    return this.selectOne<MissionVersion>(
      VERSION_COLS,
      'mission_versions',
      'mission_id = ? AND version_id = ?',
      [missionId, versionId],
    );
  }

  private requireVersion(missionId: string, versionId: string): MissionVersion {
    const v = this.getVersion(missionId, versionId);
    if (!v) throw new Error(`mission version not found: ${missionId}/${versionId}`);
    return v;
  }

  listVersions(missionId: string): MissionVersion[] {
    return this.select<MissionVersion>(
      VERSION_COLS,
      'mission_versions',
      'mission_id = ?',
      [missionId],
      'ordinal',
    );
  }

  lockVersionSpec(
    missionId: string,
    versionId: string,
    spec: { specJson: string; specSha256: string; premortemEventId?: string | null },
  ): MissionVersion | null {
    // The trigger `mission_versions_spec_locked` aborts a second call. The store does not verify
    // `specSha256` matches `specJson` (the caller's job: MissionVersions.lock, proposed), and
    // `premortem_event_id` / `locked_at` are not frozen by the trigger.
    this.write(() =>
      this.db
        .prepare(
          `UPDATE mission_versions SET spec_json = ?, spec_sha256 = ?, premortem_event_id = ?,
             state = 'locked', locked_at = ? WHERE mission_id = ? AND version_id = ?`,
        )
        .run(
          spec.specJson,
          spec.specSha256,
          spec.premortemEventId ?? null,
          this.iso(),
          missionId,
          versionId,
        ),
    );
    return this.getVersion(missionId, versionId);
  }

  setVersionState(
    missionId: string,
    versionId: string,
    state: MissionVersionState,
    scopeDecidedBy?: string,
  ): MissionVersion | null {
    this.write(() =>
      this.db
        .prepare(
          `UPDATE mission_versions SET state = ?,
             scope_decided_by = COALESCE(?, scope_decided_by),
             achieved_at = CASE WHEN ? = 'achieved' THEN ? ELSE achieved_at END
           WHERE mission_id = ? AND version_id = ?`,
        )
        .run(state, scopeDecidedBy ?? null, state, this.iso(), missionId, versionId),
    );
    return this.getVersion(missionId, versionId);
  }

  // ---- milestones --------------------------------------------------------

  insertMilestone(i: NewMilestone): Milestone {
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO milestones (id, mission_id, version_id, ordinal, scope_json, state, created_at)
           VALUES (?,?,?,?,?,'pending',?)`,
        )
        .run(i.id, i.missionId, i.versionId, i.ordinal, i.scopeJson, this.iso()),
    );
    const m = this.getMilestone(i.id);
    if (!m) throw new Error(`milestone not found: ${i.id}`);
    return m;
  }

  private getMilestone(id: string): Milestone | null {
    return selectMilestone(this.db, id);
  }

  listMilestones(missionId: string, versionId?: string): Milestone[] {
    return selectMilestones(this.db, missionId, versionId);
  }

  setMilestoneState(id: string, state: MilestoneState): Milestone | null {
    const closed = state === 'passed' || state === 'failed' || state === 'parked';
    this.write(() =>
      this.db
        .prepare('UPDATE milestones SET state = ?, closed_at = ? WHERE id = ?')
        .run(state, closed ? this.iso() : null, id),
    );
    return this.getMilestone(id);
  }

  setMilestoneResult(id: string, r: MilestoneResult): Milestone | null {
    this.write(() => updateMilestoneResult(this.db, id, r));
    return this.getMilestone(id);
  }

  // ---- backlog -----------------------------------------------------------

  insertBacklogItem(i: NewBacklogItem): BacklogItem {
    const at = this.iso();
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO backlog_items (id, mission_id, version_id, milestone_id, source_kind, source_ref,
             title, body_md, kind, rank, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'proposed',?,?)`,
        )
        .run(
          i.id,
          i.missionId,
          i.versionId ?? null,
          i.milestoneId ?? null,
          i.sourceKind,
          i.sourceRef ?? null,
          i.title,
          i.bodyMd,
          i.kind,
          i.rank,
          at,
          at,
        ),
    );
    return this.requireBacklog(i.id);
  }

  private requireBacklog(id: string): BacklogItem {
    const b = this.selectOne<BacklogItem>(BACKLOG_COLS, 'backlog_items', 'id = ?', [id]);
    if (!b) throw new Error(`backlog item not found: ${id}`);
    return b;
  }

  listBacklog(missionId: string, state?: BacklogState): BacklogItem[] {
    const where = state ? 'mission_id = ? AND state = ?' : 'mission_id = ?';
    return this.select<BacklogItem>(
      BACKLOG_COLS,
      'backlog_items',
      where,
      state ? [missionId, state] : [missionId],
      'rank',
    );
  }

  setBacklogState(
    id: string,
    state: BacklogState,
    decisionEventId?: string,
    goalId?: string,
  ): BacklogItem | null {
    this.write(() =>
      this.db
        .prepare(
          `UPDATE backlog_items SET state = ?, decision_event_id = COALESCE(?, decision_event_id),
             goal_id = COALESCE(?, goal_id), updated_at = ? WHERE id = ?`,
        )
        .run(state, decisionEventId ?? null, goalId ?? null, this.iso(), id),
    );
    return this.selectOne<BacklogItem>(BACKLOG_COLS, 'backlog_items', 'id = ?', [id]);
  }

  // ---- actions -----------------------------------------------------------

  recordActionIntent(i: NewMissionAction): MissionAction {
    const cost = i.costUsd ?? 0;
    if (!finiteNonNegative(cost)) throw new Error('invalid_cost');
    this.write(() => {
      if (i.reservationId != null) {
        const r = this.getReservation(i.reservationId);
        if (r === null || r.missionId !== i.missionId || r.state !== 'held')
          throw new Error('reservation_not_held');
      }
      const at = this.iso();
      this.db
        .prepare(
          `INSERT INTO mission_actions (id, mission_id, goal_id, attempt_n, tool_call_id, tool_name, action_class,
             target, reversible, undo_recipe_json, state, cost_usd, parent_action_id, event_id, created_at,
             idempotency_key, reservation_id, holder_pid, holder_token, heartbeat_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,'intent',?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          i.id,
          i.missionId,
          i.goalId ?? null,
          i.attemptN ?? null,
          i.toolCallId ?? null,
          i.toolName,
          i.actionClass,
          i.target,
          i.reversible ? 1 : 0,
          i.undoRecipeJson ?? null,
          cost,
          i.parentActionId ?? null,
          i.eventId,
          at,
          i.idempotencyKey ?? null,
          i.reservationId ?? null,
          process.pid,
          this.holderToken,
          at,
        );
    });
    const a = this.getAction(i.id);
    if (!a) throw new Error(`action not found: ${i.id}`);
    return a;
  }

  private actionWhere(where: string, params: unknown[]): MissionAction | null {
    const row = this.selectOne<ActionDbRow>(ACTION_COLS, 'mission_actions', where, params);
    return row ? toAction(row) : null;
  }

  private actionsWhere(where: string, params: unknown[]): MissionAction[] {
    return this.select<ActionDbRow>(
      ACTION_COLS,
      'mission_actions',
      where,
      params,
      'created_at',
    ).map(toAction);
  }

  getAction(id: string): MissionAction | null {
    return this.actionWhere('id = ?', [id]);
  }

  settleAction(
    id: string,
    outcome: {
      state: Extract<MissionActionState, 'done' | 'failed' | 'unresolved'>;
      costUsd?: number;
      resultJson?: string;
    },
  ): MissionAction | null {
    if (outcome.costUsd !== undefined && !finiteNonNegative(outcome.costUsd))
      throw new Error('invalid_cost');
    // Only an `intent` row settles; a settled or unknown id changes nothing and returns null.
    const { changes } = this.write(() =>
      this.db
        .prepare(
          `UPDATE mission_actions SET state = ?, cost_usd = COALESCE(?, cost_usd),
             result_json = COALESCE(?, result_json), finished_at = ?
           WHERE id = ? AND state = 'intent'`,
        )
        .run(outcome.state, outcome.costUsd ?? null, outcome.resultJson ?? null, this.iso(), id),
    );
    return changes === 0 ? null : this.getAction(id);
  }

  markUndone(
    id: string,
    state: Extract<MissionActionState, 'undone' | 'undo_failed'>,
  ): MissionAction | null {
    const { changes } = this.write(() =>
      this.db
        .prepare("UPDATE mission_actions SET state = ? WHERE id = ? AND state = 'done'")
        .run(state, id),
    );
    return changes === 0 ? null : this.getAction(id);
  }

  findActionByKey(idempotencyKey: string): MissionAction | null {
    return this.actionWhere('idempotency_key = ?', [idempotencyKey]);
  }

  listIntents(olderThanIso: string): MissionAction[] {
    return this.actionsWhere("state = 'intent' AND COALESCE(heartbeat_at, created_at) < ?", [
      olderThanIso,
    ]);
  }

  listOpenIntents(): MissionAction[] {
    return this.actionsWhere("state = 'intent'", []);
  }

  heartbeatAction(id: string): MissionAction | null {
    const { changes } = this.write(() =>
      this.db
        .prepare("UPDATE mission_actions SET heartbeat_at = ? WHERE id = ? AND state = 'intent'")
        .run(this.iso(), id),
    );
    return changes === 0 ? null : this.getAction(id);
  }

  isHolderAlive(pid: number | null, token: string | null): boolean {
    if (token !== null && token === this.holderToken) return true;
    return pid !== null && this.isPidAlive(pid);
  }

  bumpReconcile(id: string): number | null {
    const { changes } = this.write(() =>
      this.db
        .prepare(
          `UPDATE mission_actions SET reconcile_attempts = reconcile_attempts + 1, last_reconcile_at = ?
           WHERE id = ? AND state = 'intent'`,
        )
        .run(this.iso(), id),
    );
    return changes === 0 ? null : (this.getAction(id)?.reconcileAttempts ?? null);
  }

  findBacklogByGoalId(goalId: string): BacklogItem | null {
    return this.selectOne<BacklogItem>(BACKLOG_COLS, 'backlog_items', 'goal_id = ?', [goalId]);
  }

  listActions(missionId: string): MissionAction[] {
    return this.actionsWhere('mission_id = ?', [missionId]);
  }

  // ---- events ------------------------------------------------------------

  appendEvent(i: NewMissionEvent): MissionEvent {
    if (i.parentId === i.id) throw new Error(`mission event ${i.id} cannot be its own parent`);
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO mission_events (id, mission_id, trace_id, parent_id, kind, actor, ref_store, ref_id,
             payload_json, redacted, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          i.id,
          i.missionId,
          i.traceId,
          i.parentId ?? null,
          i.kind,
          i.actor,
          i.refStore ?? null,
          i.refId ?? null,
          i.payloadJson,
          i.redacted ? 1 : 0,
          this.iso(),
        ),
    );
    const row = this.selectOne<EventDbRow>(EVENT_COLS, 'mission_events', 'id = ?', [i.id]);
    if (!row) throw new Error(`event not found: ${i.id}`);
    return toEvent(row);
  }

  listEvents(missionId: string, opts: { limit?: number; sinceAt?: string } = {}): MissionEvent[] {
    const where = opts.sinceAt ? 'mission_id = ? AND at >= ?' : 'mission_id = ?';
    const params: unknown[] = opts.sinceAt ? [missionId, opts.sinceAt] : [missionId];
    if (opts.limit === undefined) {
      return this.select<EventDbRow>(EVENT_COLS, 'mission_events', where, params, 'at').map(
        toEvent,
      );
    }
    // Newest N, returned oldest first (the getMessages({ limit }) convention).
    const rows = this.db
      .prepare(
        `SELECT ${EVENT_COLS} FROM mission_events WHERE ${where} ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, opts.limit) as EventDbRow[];
    return rows.reverse().map(toEvent);
  }

  getEvent(id: string): MissionEvent | null {
    const row = this.selectOne<EventDbRow>(EVENT_COLS, 'mission_events', 'id = ?', [id]);
    return row ? toEvent(row) : null;
  }

  findEventByRef(missionId: string, kind: MissionEventKind, refId: string): MissionEvent | null {
    const row = this.db
      .prepare(
        `SELECT ${EVENT_COLS} FROM mission_events WHERE mission_id = ? AND kind = ? AND ref_id = ? ORDER BY rowid LIMIT 1`,
      )
      .get(missionId, kind, refId) as EventDbRow | undefined;
    return row ? toEvent(row) : null;
  }

  hasEvent(missionId: string, kind: MissionEventKind, refId: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT 1 FROM mission_events WHERE mission_id = ? AND kind = ? AND ref_id = ? LIMIT 1',
        )
        .get(missionId, kind, refId) !== undefined
    );
  }

  lineage(eventId: string): MissionEvent[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM mission_events WHERE id = ?
           UNION
           SELECT e.id FROM mission_events e JOIN tree ON e.parent_id = tree.id
         )
         SELECT ${EVENT_COLS} FROM mission_events WHERE id IN (SELECT id FROM tree)
         ORDER BY at, rowid`,
      )
      .all(eventId) as EventDbRow[];
    return rows.map(toEvent);
  }

  // ---- wakeups, reservations, reports ------------------------------------

  insertWakeup(i: NewMissionWakeup): MissionWakeup {
    this.write(() =>
      this.db
        .prepare(
          `INSERT INTO wakeups (id, mission_id, source, reason, fire_at, event_ref, reservation_id, state,
             created_by_event_id, created_at) VALUES (?,?,?,?,?,?,?,'pending',?,?)`,
        )
        .run(
          i.id,
          i.missionId,
          i.source,
          i.reason,
          i.fireAt,
          i.eventRef ?? null,
          i.reservationId ?? null,
          i.createdByEventId,
          this.iso(),
        ),
    );
    const w = this.selectOne<MissionWakeup>(WAKEUP_COLS, 'wakeups', 'id = ?', [i.id]);
    if (!w) throw new Error(`wakeup not found: ${i.id}`);
    return w;
  }

  listWakeups(missionId: string, state?: MissionWakeupState): MissionWakeup[] {
    const where = state ? 'mission_id = ? AND state = ?' : 'mission_id = ?';
    return this.select<MissionWakeup>(
      WAKEUP_COLS,
      'wakeups',
      where,
      state ? [missionId, state] : [missionId],
      'fire_at',
    );
  }

  listReservations(missionId: string, day?: string): MissionReservation[] {
    const where = day ? 'mission_id = ? AND day = ?' : 'mission_id = ?';
    return this.select<MissionReservation>(
      RESERVATION_COLS,
      'mission_reservations',
      where,
      day ? [missionId, day] : [missionId],
      'created_at',
    );
  }

  getReservation(id: string): MissionReservation | null {
    return selectReservation(this.db, id);
  }

  reserveBudget(i: NewBudgetReservation): ReserveBudgetResult {
    return this.write(() =>
      reserveBudgetRow(this.db, i, this.iso(), { pid: process.pid, token: this.holderToken }),
    );
  }

  settleReservation(id: string, spentUsd: number): MissionReservation | null {
    if (!finiteNonNegative(spentUsd)) throw new Error('invalid_spend');
    const changes = this.write(() => settleReservationRow(this.db, id, spentUsd));
    return changes === 0 ? null : this.getReservation(id);
  }

  releaseReservation(id: string): MissionReservation | null {
    const changes = this.write(() => releaseReservationRow(this.db, id));
    return changes === 0 ? null : this.getReservation(id);
  }

  spentToday(day: string, missionId?: string): MissionDaySpend {
    if (!DAY.test(day)) throw new Error('invalid_day');
    return sumReservations(
      this.db,
      { day, ...(missionId !== undefined ? { missionId } : {}) },
      this.iso(),
    );
  }

  insertReport(i: NewMissionReport): MissionReport {
    this.write(() => insertReportRow(this.db, i, this.iso()));
    const r = selectReport(this.db, i.id);
    if (!r) throw new Error(`report not found: ${i.id}`);
    return r;
  }

  settleReport(id: string, patch: MissionReportSettle): MissionReport | null {
    const changed = this.write(() => settleReportRow(this.db, id, patch));
    return changed === 0 ? null : selectReport(this.db, id);
  }

  claimReport(id: string, claim: MissionReportClaim): MissionReport | null {
    const changed = this.write(() => claimReportRow(this.db, id, claim));
    return changed === 0 ? null : selectReport(this.db, id);
  }

  listReports(missionId: string, kind?: MissionReportKind): MissionReport[] {
    const where = kind ? 'mission_id = ? AND kind = ?' : 'mission_id = ?';
    return this.select<MissionReport>(
      REPORT_COLS,
      'reports',
      where,
      kind ? [missionId, kind] : [missionId],
      'created_at',
    );
  }
}
