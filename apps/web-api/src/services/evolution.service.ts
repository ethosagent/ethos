import type { EvolutionSettings } from '@ethosagent/config';
import { EthosError } from '@ethosagent/types';
import type {
  EvolutionDiffOutputSchema,
  EvolutionMetricsOutputSchema,
  EvolutionRefusalCode,
  EvolutionRestoreOutputSchema,
  EvolutionSendOutputSchema,
  EvolutionStatusOutputSchema,
  EvolutionTreeOutputSchema,
  EvolutionVariantOutputSchema,
} from '@ethosagent/web-contracts';
import { EVOLUTION_REFUSAL_CODES } from '@ethosagent/web-contracts';
import type { Harness, PersonalityKind } from '@ethosagent/wiring';
import type { z } from 'zod';
import type { LearningRefusalCode, LearningServiceResult } from './learning.service';

// The web half of harness evolution (plan 05 Task F2, D20): `evolution.*`.
//
// Thin by construction. Every method opens a `Harness` for the CURRENT settings and calls one of its
// methods, so the gate (kill switch `evolution.enabled`, the `evolution.personalities` opt-in, the
// built-in refusal D16, reconcile D15) is `begin` in packages/wiring/src/harness.ts, once, for web and
// CLI alike; nothing here re-implements it (pinned by __tests__/evolution.rpc.test.ts "kill switch").
//
// What this file owns is mapping: an `EthosError` (or a send refusal carried in `details.refusal`)
// becomes an `EvolutionRefusal` with the plan's status code, and `restore` is two steps: submit a
// `variant` candidate, then `learning.approve` with an override reason, so the inbox audit shows both
// (D20). Nothing here writes a live personality file: promotion is the inbox's alone.

export class EvolutionRefusal extends Error {
  readonly reasons: string[];
  constructor(
    readonly code: EvolutionRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'EvolutionRefusal';
    // The status is `evolutionRefusalStatus[code]` (web-contracts), applied in rpc/evolution.ts.
    // The plan's `{ code, reasons }` body carries the sentence.
    this.reasons = [message];
  }
}

export type EvolutionHarnessFactory = (args: {
  settings: EvolutionSettings;
  personalityKind(id: string): Promise<PersonalityKind | null>;
}) => Promise<Harness>;

export interface EvolutionServiceOptions {
  /** `evolution.*` as it stands in config.yaml, read per call so a Settings save shows at once. */
  readSettings(): Promise<EvolutionSettings>;
  /** `describe(id)` of the personality registry: the same `builtin` flag `requireMutable` reads. */
  personalities: { describe(id: string): { builtin: boolean } | null };
  /** Absent in hosts that cannot compose a harness (the desktop app today): every call refuses `unavailable`. */
  harness?: EvolutionHarnessFactory;
  learning: { approve: LearningApprove };
}

type LearningApprove = (input: {
  candidateId: string;
  decidedBy: string;
  override?: { reason: string };
}) => Promise<LearningServiceResult<unknown>>;

type Out<T extends z.ZodType> = z.infer<T>;

/** Engine refusals that are not wire codes: both mean the variant id names nothing in this archive. */
const ENGINE_ALIASES: Readonly<Record<string, EvolutionRefusalCode>> = {
  variant_not_found: 'not_found',
  variant_mismatch: 'not_found',
};

/** What the inbox's `approve` can refuse -> the wire code; absent codes leave the candidate pending. */
const RESTORE_APPROVE_REFUSALS: Partial<Record<LearningRefusalCode, EvolutionRefusalCode>> = {
  stale: 'stale',
  invalid: 'surface',
  locked: 'locked',
  live_edited: 'live_edited',
  not_found: 'not_found',
  not_promotable: 'not_eligible',
};

function isRefusalCode(s: string): s is EvolutionRefusalCode {
  return EVOLUTION_REFUSAL_CODES.some((c) => c === s);
}

function refusalOf(err: EthosError): string | null {
  const d = err.details;
  return typeof d === 'object' && d !== null && 'refusal' in d && typeof d.refusal === 'string'
    ? d.refusal
    : null;
}

/**
 * Maps what a harness method throws to the plan's status codes by `details.refusal` alone (set by
 * packages/wiring/src/harness.ts); rethrows anything else. The gate's own codes
 * (`evolution_disabled`, `not_opted_in`, `built_in`, `not_found`) come from there too, so this file
 * holds no copy of the gate.
 */
export function toRefusal(err: unknown): never {
  if (err instanceof EvolutionRefusal) throw err;
  const raw = err instanceof EthosError ? refusalOf(err) : null;
  if (!(err instanceof EthosError) || raw === null) throw err;
  const code = isRefusalCode(raw) ? raw : ENGINE_ALIASES[raw];
  if (code === undefined) throw err;
  throw new EvolutionRefusal(code, err.cause);
}

export class EvolutionService {
  constructor(private readonly opts: EvolutionServiceOptions) {}

  /** Opens a harness for the current settings, runs `fn`, always closes it; refusals are mapped. */
  private async withHarness<T>(fn: (h: Harness) => Promise<T>): Promise<T> {
    const settings = await this.opts.readSettings();
    const factory = this.opts.harness;
    if (!factory) {
      throw new EvolutionRefusal('unavailable', 'Harness evolution is not available in this host.');
    }
    const harness = await factory({
      settings,
      personalityKind: async (id) => this.kindOf(id),
    });
    try {
      return await fn(harness);
    } catch (err) {
      return toRefusal(err);
    } finally {
      harness.close();
    }
  }

  private kindOf(id: string): PersonalityKind | null {
    const d = this.opts.personalities.describe(id);
    return d ? (d.builtin ? 'builtin' : 'user') : null;
  }

  /**
   * A probe through the harness gate. `evolution.enabled: false` answers without opening the archive;
   * a personality that is not opted in reads as `enabled: false`; unknown and built-in refuse.
   */
  async status(personalityId: string): Promise<Out<typeof EvolutionStatusOutputSchema>> {
    const settings = await this.opts.readSettings();
    const off = {
      enabled: false as const,
      liveVariantId: null,
      runs: [],
      quota: { used: 0, max: settings.heldout.maxQueriesPerVersion },
    };
    if (!settings.enabled) return off;
    try {
      return await this.withHarness(async (h) => {
        const o = await h.overview(personalityId);
        return {
          enabled: true as const,
          liveVariantId: o.liveVariantId,
          runs: o.runs.map((r) => ({ ...r })),
          quota: o.quota,
        };
      });
    } catch (err) {
      if (err instanceof EvolutionRefusal && err.code === 'not_opted_in') return off;
      throw err;
    }
  }

  async tree(input: {
    personalityId: string;
    epoch?: number | undefined;
  }): Promise<Out<typeof EvolutionTreeOutputSchema>> {
    return this.withHarness(async (h) => {
      const { nodes } = await h.lineage(input.personalityId);
      const epoch = input.epoch ?? Math.max(0, ...nodes.map((n) => n.epoch));
      return {
        nodes: nodes
          .filter((n) => n.epoch === epoch)
          .map((n) => ({
            id: n.id,
            parentId: n.parentId,
            epoch: n.epoch,
            depth: n.depth,
            status: n.status,
            reason: n.statusReason,
            alphaTrain: n.alpha,
            alphaHeldout: n.alphaHeldout,
            children: n.children,
            op: n.opKind ? { kind: n.opKind, rationale: n.opRationale ?? '' } : null,
            promotionState: n.promotionState,
            live: n.live,
          })),
      };
    });
  }

  async variant(variantId: string): Promise<Out<typeof EvolutionVariantOutputSchema>> {
    return this.withHarness(async (h) => {
      const d = await h.detail(variantId);
      const v = d.variant;
      return {
        row: {
          id: v.id,
          personalityId: v.personalityId,
          parentId: v.parentId,
          epoch: v.epoch,
          origin: v.origin,
          status: v.status,
          statusReason: v.statusReason,
          promotionState: v.promotionState,
          candidateId: v.candidateId,
          createdAt: v.createdAt,
          op: v.op ? { kind: v.op.kind, rationale: v.op.rationale } : null,
          files: Object.entries(v.manifest)
            .filter(([, hash]) => hash !== null)
            .map(([rel]) => rel)
            .sort(),
        },
        lineage: d.lineage,
        latestTrain: d.latestTrain,
        latestHeldout: d.latestHeldout,
        costUsd: d.costUsd,
        admittedFor: d.admittedFor,
        descriptor: d.descriptor,
      };
    });
  }

  async diff(input: {
    a: string;
    b?: string | undefined;
  }): Promise<Out<typeof EvolutionDiffOutputSchema>> {
    return this.withHarness(async (h) => {
      const d = await h.diff(input.a, input.b);
      return {
        a: d.a,
        b: d.b,
        files: d.files.map((f) => ({ rel: f.path, before: f.before, after: f.after })),
      };
    });
  }

  async send(variantId: string): Promise<Out<typeof EvolutionSendOutputSchema>> {
    return this.withHarness(async (h) => {
      const r = await h.send(variantId);
      return { candidateId: r.candidateId };
    });
  }

  /** Submit a `variant` candidate for the ancestor, then approve it with an override reason (D20). */
  async restore(input: {
    variantId: string;
    reason: string;
    decidedBy: string;
  }): Promise<Out<typeof EvolutionRestoreOutputSchema>> {
    return this.withHarness(async (h) => {
      const detail = await h.detail(input.variantId);
      const id = detail.variant.id;
      const sub = await h.restore(detail.variant.personalityId, id, {
        origin: 'web',
        actor: 'web',
      });
      const approved = await this.opts.learning.approve({
        candidateId: sub.candidateId,
        decidedBy: input.decidedBy,
        override: { reason: `restore ancestor ${id}: ${input.reason}` },
      });
      if (approved.ok) return { candidateId: sub.candidateId, approved: true };
      const code = RESTORE_APPROVE_REFUSALS[approved.code];
      if (code) throw new EvolutionRefusal(code, approved.reason);
      // `override_required` and the replay codes: the candidate is submitted and still awaits a human.
      return { candidateId: sub.candidateId, approved: false };
    });
  }

  async metrics(personalityId: string): Promise<Out<typeof EvolutionMetricsOutputSchema>> {
    return this.withHarness(async (h) => {
      const m = await h.metrics(personalityId);
      return {
        bestHeldout: m.bestHeldout.map((p) => ({ at: p.at, value: p.best, live: p.live })),
        costPerGeneration: m.costPerGeneration.points.map((p) => ({
          at: p.at,
          value: p.costUsd,
          label: `${p.runId.slice(0, 8)}#${p.n}`,
        })),
        costMedian: m.costPerGeneration.median,
        rollbackRate: m.rollback.rate,
        promoted: m.rollback.promoted,
        rolledBack: m.rollback.rolledBack,
        admissionRate: m.admission.rate,
        dedupeRate: m.dedupeRate,
        quota: m.quota,
        winShare: m.winShare,
      };
    });
  }
}
