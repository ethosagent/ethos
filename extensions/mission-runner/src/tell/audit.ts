import { randomUUID } from 'node:crypto';
import { redactJson, redactString } from '@ethosagent/safety-redact';
import type {
  MissionActor,
  MissionAuditStore,
  MissionEvent,
  MissionEventKind,
  MissionEventRefStore,
} from '@ethosagent/types';

/** Largest serialized payload kept whole; above it the payload becomes a stub. */
export const MAX_PAYLOAD_BYTES = 64 * 1024;
const PREVIEW_CHARS = 1024;

/** Redacts every object key of a plain JSON value, recursively. */
function redactKeys(value: unknown, extra: string[] | undefined): unknown {
  if (Array.isArray(value)) return value.map((v) => redactKeys(v, extra));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[redactString(k, extra)] = redactKeys(v, extra);
    return out;
  }
  return value;
}

/** The store methods the audit uses. `MissionStore` satisfies it structurally. */
export type AuditStore = MissionAuditStore;

export interface AppendEventInput {
  missionId: string;
  kind: MissionEventKind;
  actor: MissionActor;
  /** Any JSON-serialisable value; it is redacted before it is stored. */
  payload: unknown;
  parentId?: string;
  refStore?: MissionEventRefStore;
  refId?: string;
}

/**
 * A read-only lookup into another store, by the id an event's `refId` carries. Returns the row or
 * `null`. The audit only ever calls these; it holds no write port to initiatives, goals,
 * observability or evidence (the fakes in `mission-audit-lineage.test.ts` throw on any other call).
 */
export type AuditRefReader = (refId: string) => unknown | Promise<unknown>;
export type AuditRefReaders = Partial<Record<MissionEventRefStore, AuditRefReader>>;

export interface MissionAuditOptions {
  newId?: () => string;
  /** Extra regex sources passed to `redactJson` (the same shape `redactString` takes). */
  redactPatterns?: string[];
  refs?: AuditRefReaders;
}

export interface TimelineEntry {
  event: MissionEvent;
  /** The joined row, read at call time and never stored. Absent when the event has no ref or no reader. */
  ref?: unknown;
  /** Set when the reader threw; the entry still renders. */
  refError?: string;
}

export interface AuditLineage {
  event: MissionEvent;
  /** Root first, ending at the event's parent. Stops at a missing parent or a parent cycle. */
  ancestors: MissionEvent[];
  /** The event's descendants through `parent_id`, oldest first (the store's `lineage`, minus the event itself). */
  descendants: MissionEvent[];
}

/**
 * The single writer of `mission_events` (Global constraints, single owners). It INSERTs only:
 * the store has no update or delete for events, and the schema's triggers refuse both (pinned by
 * `extensions/mission-store/src/__tests__/audit-immutable.test.ts`).
 *
 * - Every row carries the mission's `trace_id`, read from the mission row, never from the caller
 *   (`mission-audit-lineage.test.ts`, "every event carries the mission trace id").
 * - `payload` is run through `redactJson` before the INSERT, so no secret the redactor knows is
 *   stored (`mission-audit-redaction.test.ts`). `redacted` is true when redaction changed the
 *   payload. Object KEYS are redacted too, recursively (`mission-audit-review-fixes.test.ts`, "redacts
 *   object keys"). `actor`, `kind`, `refStore` and `refId` are set by code, never taken from model
 *   text, and are stored as given.
 * - A parent must be an existing event of the SAME mission, else `parent_not_in_mission`; `lineage`
 *   never returns another mission's events (`mission-audit-review-fixes.test.ts`). The parent check
 *   is a point lookup (`MissionStore.getEvent`), not a timeline scan (`audit-parent-lookup.test.ts`).
 * - A serialized payload over `MAX_PAYLOAD_BYTES` is stored as a stub `{ truncated, bytes, preview }`
 *   (`mission-audit-review-fixes.test.ts`, "truncates an oversized payload").
 * - `timeline` joins rows from other stores at read time through the injected read-only readers
 *   and never copies their content (`mission-audit-lineage.test.ts`, "timeline joins ...").
 * Limitation: a second process writing the same db through another `MissionAudit` is not
 *   coordinated; ids are unique by primary key and the store refuses a reused id.
 */
export class MissionAudit {
  // ES-private (not TS `private`): no property path from a holder of the audit reaches the store.
  readonly #store: AuditStore;
  readonly #newId: () => string;
  readonly #extra: string[] | undefined;
  readonly #refs: AuditRefReaders;

  constructor(store: AuditStore, opts: MissionAuditOptions = {}) {
    this.#store = store;
    this.#newId = opts.newId ?? randomUUID;
    this.#extra = opts.redactPatterns;
    this.#refs = opts.refs ?? {};
  }

  /** Appends one event and returns the stored row. Throws when the mission does not exist. */
  append(input: AppendEventInput): MissionEvent {
    const mission = this.#store.getMission(input.missionId);
    if (mission === null) throw new Error(`mission_not_found: ${input.missionId}`);
    // Round-trip first so Dates, class instances and undefined reach the redactor as plain JSON.
    if (input.parentId !== undefined) {
      const parent = this.#store.getEvent(input.parentId);
      if (parent === null || parent.missionId !== mission.id)
        throw new Error(`parent_not_in_mission: ${input.parentId}`);
    }
    const plain: unknown = JSON.parse(JSON.stringify(input.payload ?? null) ?? 'null');
    const raw = JSON.stringify({ payload: plain });
    const clean = redactJson({ payload: redactKeys(plain, this.#extra) }, this.#extra);
    let payloadJson = JSON.stringify(clean.payload);
    const bytes = Buffer.byteLength(payloadJson);
    if (bytes > MAX_PAYLOAD_BYTES) {
      payloadJson = JSON.stringify({
        truncated: true,
        bytes,
        preview: payloadJson.slice(0, PREVIEW_CHARS),
      });
    }
    return this.#store.appendEvent({
      id: this.#newId(),
      missionId: mission.id,
      traceId: mission.traceId,
      kind: input.kind,
      actor: input.actor,
      payloadJson,
      redacted: JSON.stringify(clean) !== raw,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(input.refStore !== undefined ? { refStore: input.refStore } : {}),
      ...(input.refId !== undefined ? { refId: input.refId } : {}),
    });
  }

  /** Events oldest first (rowid tie-break in the store), each joined with its ref when a reader exists. */
  async timeline(
    missionId: string,
    opts: { limit?: number; sinceAt?: string } = {},
  ): Promise<TimelineEntry[]> {
    const events = this.#store.listEvents(missionId, opts);
    const cache = new Map<string, Promise<unknown>>();
    const out: TimelineEntry[] = [];
    for (const event of events) {
      const reader = event.refStore === null ? undefined : this.#refs[event.refStore];
      if (reader === undefined || event.refStore === null || event.refId === null) {
        out.push({ event });
        continue;
      }
      const key = `${event.refStore}\u0000${event.refId}`;
      let pending = cache.get(key);
      if (pending === undefined) {
        pending = Promise.resolve().then(() => reader(event.refId as string));
        cache.set(key, pending);
      }
      try {
        out.push({ event, ref: (await pending) ?? null });
      } catch (err) {
        out.push({ event, ref: null, refError: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  /** The chain through `event`: its ancestors up to the root, and its descendants. Null for an unknown event. */
  lineage(missionId: string, eventId: string): AuditLineage | null {
    const all = this.#store.listEvents(missionId);
    const byId = new Map(all.map((e) => [e.id, e]));
    const event = byId.get(eventId);
    if (event === undefined) return null;
    const ancestors: MissionEvent[] = [];
    const seen = new Set<string>([event.id]);
    let at = event.parentId === null ? undefined : byId.get(event.parentId);
    while (at !== undefined && !seen.has(at.id)) {
      seen.add(at.id);
      ancestors.unshift(at);
      at = at.parentId === null ? undefined : byId.get(at.parentId);
    }
    const descendants = this.#store
      .lineage(eventId)
      .filter((e) => e.id !== eventId && e.missionId === missionId);
    return { event, ancestors, descendants };
  }
}
