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
  constructor(
    readonly status: 404 | 409,
    readonly code: EvolutionRefusalCode | 'not_found',
    message: string,
    readonly reasons: string[] = [],
  ) {
    super(message);
    this.name = 'EvolutionRefusal';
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

/** `SendRefusal` (packages/harness-evolution promotion.ts) -> the wire code. */
const SEND_REFUSALS: Record<string, EvolutionRefusalCode | 'not_found'> = {
  not_found: 'not_found',
  not_eligible: 'not_eligible',
  no_heldout_win: 'no_heldout_win',
  live_drifted: 'live_drifted',
  already_sent: 'already_sent',
  already_live: 'already_live',
  nothing_to_send: 'nothing_to_send',
  surface: 'surface',
  config_invalid: 'config_invalid',
};

/** What the inbox's `approve` can refuse -> the wire code; absent codes leave the candidate pending. */
const RESTORE_APPROVE_REFUSALS: Partial<
  Record<LearningRefusalCode, EvolutionRefusalCode | 'not_found'>
> = {
  stale: 'stale',
  invalid: 'surface',
  locked: 'locked',
  live_edited: 'live_edited',
  not_found: 'not_found',
  not_promotable: 'not_eligible',
};

function refusalOf(err: unknown): string | null {
  if (!(err instanceof EthosError)) return null;
  const d = err.details;
  if (typeof d === 'object' && d !== null && 'refusal' in d && typeof d.refusal === 'string') {
    return d.refusal;
  }
  return null;
}

/** Maps what a harness method throws to the plan's status codes; rethrows anything else. */
export function toRefusal(err: unknown, settings: EvolutionSettings): never {
  if (err instanceof EvolutionRefusal) throw err;
  if (!(err instanceof EthosError)) throw err;
  const refusal = refusalOf(err);
  if (refusal === 'variant_not_found' || refusal === 'variant_mismatch')
    throw new EvolutionRefusal(404, 'not_found', err.cause);
  if (refusal === 'no_parent') throw new EvolutionRefusal(404, 'no_parent', err.cause);
  if (refusal === 'ambiguous_variant') {
    throw new EvolutionRefusal(409, 'ambiguous_variant', err.cause);
  }
  if (refusal !== null) {
    const code = SEND_REFUSALS[refusal];
    if (code === 'not_found') throw new EvolutionRefusal(404, 'not_found', err.cause);
    if (code) throw new EvolutionRefusal(409, code, err.cause, [err.cause]);
  }
  switch (err.code) {
    case 'PERSONALITY_NOT_FOUND':
      throw new EvolutionRefusal(404, 'not_found', err.cause);
    case 'PERSONALITY_READ_ONLY':
      throw new EvolutionRefusal(409, 'built_in', err.cause);
    case 'CONFIG_INVALID':
      // A malformed constitution carries `details.refusal: 'config_invalid'` (handled above); the
      // rest of CONFIG_INVALID is the evolution gate itself.
      throw new EvolutionRefusal(
        409,
        settings.enabled ? 'not_opted_in' : 'evolution_disabled',
        err.cause,
      );
    case 'CONFIG_MISSING':
      throw new EvolutionRefusal(409, 'no_suite', err.cause);
    case 'NOT_CONFIGURED':
    case 'INVALID_INPUT':
      throw new EvolutionRefusal(409, 'unavailable', err.cause);
    default:
      throw err;
  }
}

export class EvolutionService {
  constructor(private readonly opts: EvolutionServiceOptions) {}

  /** Opens a harness for the current settings, runs `fn`, always closes it; refusals are mapped. */
  private async withHarness<T>(fn: (h: Harness, s: EvolutionSettings) => Promise<T>): Promise<T> {
    const settings = await this.opts.readSettings();
    const factory = this.opts.harness;
    if (!factory) {
      throw new EvolutionRefusal(
        409,
        'unavailable',
        'Harness evolution is not available in this host.',
      );
    }
    const harness = await factory({
      settings,
      personalityKind: async (id) => this.kindOf(id),
    });
    try {
      return await fn(harness, settings);
    } catch (err) {
      return toRefusal(err, settings);
    } finally {
      harness.close();
    }
  }

  private kindOf(id: string): PersonalityKind | null {
    const d = this.opts.personalities.describe(id);
    return d ? (d.builtin ? 'builtin' : 'user') : null;
  }

  async status(personalityId: string): Promise<Out<typeof EvolutionStatusOutputSchema>> {
    const settings = await this.opts.readSettings();
    const kind = this.kindOf(personalityId);
    if (kind === null) {
      throw new EvolutionRefusal(404, 'not_found', `Personality "${personalityId}" not found.`);
    }
    if (kind === 'builtin') {
      throw new EvolutionRefusal(
        409,
        'built_in',
        `Personality "${personalityId}" is built-in; harness evolution only evolves user personalities.`,
      );
    }
    const max = settings.heldout.maxQueriesPerVersion;
    if (!settings.enabled || !settings.personalities.includes(personalityId)) {
      return { enabled: false, liveVariantId: null, runs: [], quota: { used: 0, max } };
    }
    return this.withHarness(async (h) => {
      const o = await h.overview(personalityId);
      return {
        enabled: true,
        liveVariantId: o.liveVariantId,
        runs: o.runs.map((r) => ({ ...r })),
        quota: o.quota,
      };
    });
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
      if (code === 'not_found')
        throw new EvolutionRefusal(404, 'not_found', approved.reason, [approved.reason]);
      if (code) throw new EvolutionRefusal(409, code, approved.reason, [approved.reason]);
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
