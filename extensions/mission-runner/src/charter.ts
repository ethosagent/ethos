import { homedir } from 'node:os';
import type { Constitution, MissionCharter } from '@ethosagent/types';
import { parse } from 'yaml';
import { z } from 'zod';
import { LEVEL_LABELS, MODE_LABELS } from './tell/labels';
import { isIanaZone, localDay } from './tell/report-time';
import { parseMissionOwnerChannel } from './tell/reporter-types';

/**
 * Strict schema for `~/.ethos/missions/<id>/charter.yaml`. `.strict()` on the root and every
 * nested object, like `InitiativeFileSchema`, so a key such as `allowWrites`, `skipChecks` or
 * `model` fails instead of looking like a granted capability. Custom refinements use a stable
 * refusal code as their message (`personality_required`, `network_allow_not_local`, ...).
 * Pinned by `__tests__/charter-schema.test.ts`.
 *
 * Spend semantics (decided, N-12): an ABSENT `grant.spend` block means nothing is granted (the ceiling
 * check counts it as 0, `checkCharterAgainstConstitution`), so dropping the block narrows and adding
 * one widens. WITHIN a present block, `usd_per_day` is the cap and an absent `usd_total` or
 * `one_off_max_usd` means no extra cap beyond `usd_per_day`: adding one narrows, removing one or
 * raising any widens (`widerSpend`; `charter-review-fixes.test.ts`). `usd_per_goal` (optional, at most
 * `usd_per_day`) widens when its effective value (`goalCapUsd`, absent = $3) rises (`charter-goal-cap.test.ts`). A missing `grant.network` may
 * reach nothing outside the sandbox. No missing key is ever read as "skip the check".
 */

/** Action classes that cannot be undone; a grant names them with a cap (plan D12). */
export const IRREVERSIBLE_CLASSES = [
  'payment',
  'outbound_message',
  'delete_unowned',
  'domain_purchase',
  'dns_change',
] as const;

const LOCAL_HOST_PORT = /^(localhost|127\.0\.0\.1):([1-9]\d{0,4})$/;
/** A `grant.network.allow` entry: `localhost:<port>` or `127.0.0.1:<port>`, port 1..65535, no leading zero. */
export const localHostPort = (s: string): boolean => {
  const m = LOCAL_HOST_PORT.exec(s);
  return m !== null && Number(m[2]) <= 65535;
};
const isCalendarDate = (s: string): boolean => {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const HH_MM = /^([01]?\d|2[0-3]):[0-5]\d$/;
const usd = z.number().finite().nonnegative();
const level = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);

const OwnerChannel = z.string().refine((s) => parseMissionOwnerChannel(s) !== null, {
  message: "must be 'local' or <platform>:<chatId>, e.g. telegram:12345",
});

const Grant = z
  .object({
    github: z
      .object({
        org: z.string().min(1),
        repos: z.array(z.string().min(1)),
        create: z.boolean().optional(),
      })
      .strict()
      .optional(),
    git: z
      .object({ remote: z.string().min(1), create: z.boolean().optional() })
      .strict()
      .optional(),
    deploy: z
      .array(
        z.union([
          z
            .object({ vercel: z.object({ projects: z.array(z.string().min(1)) }).strict() })
            .strict(),
          z
            .object({
              local: z
                .object({
                  compose: z.string().min(1),
                  port: z.number().int().min(1).max(65535),
                })
                .strict(),
            })
            .strict(),
        ]),
      )
      .optional(),
    services: z.array(z.string().min(1)).optional(),
    spend: z
      .object({
        usd_per_day: usd,
        usd_total: usd.optional(),
        one_off_max_usd: usd.optional(),
        usd_per_goal: z.number().finite().positive().optional(),
      })
      .strict()
      .optional(),
    hardline_allowed: z
      .array(
        z
          .object({ class: z.enum(IRREVERSIBLE_CLASSES), max_usd: z.number().finite().positive() })
          .strict(),
      )
      .optional(),
    network: z
      .object({
        allow: z.array(z.string().refine(localHostPort, { message: 'network_allow_not_local' })),
      })
      .strict()
      .optional(),
  })
  .strict();

const Trigger = z.union([
  z
    .object({
      github: z.object({ hook: z.string().min(1), events: z.array(z.string().min(1)) }).strict(),
    })
    .strict(),
  z.object({ git: z.array(z.literal('ci_failed')) }).strict(),
  z
    .object({
      watch: z
        .object({
          url: z.string().min(1),
          every_minutes: z.number().int().positive().optional(),
          after: z.literal('first_deploy').optional(),
        })
        .strict(),
    })
    .strict(),
]);

/**
 * `canary` (plan Task 3.2): after a `deploy`, probe `health_url` for `window_seconds` (every
 * `interval_seconds`, default 10) and roll back on the first failed probe. Additive to the charter
 * schema here, not to `MissionCharter` in `@ethosagent/types` (frozen); `canaryConfigFromCharter`
 * (act/ship.ts) reads it. The probe goes through `missionFetch`, so a loopback URL also needs its
 * `host:port` in `grant.network.allow`. Pinned by ship.test.ts, "canary in the charter".
 */
export const CharterCanarySchema = z
  .object({
    health_url: z.string().refine((s) => /^https?:\/\/[^\s/]+/.test(s) && URL.canParse(s), {
      message: 'canary_url_invalid',
    }),
    window_seconds: z.number().int().min(1).max(3600),
    interval_seconds: z.number().int().min(1).max(300).optional(),
  })
  .strict();

export const MissionCharterSchema = z
  .object({
    id: z
      .string()
      .max(64, { message: 'invalid_id' })
      .regex(/^[a-z0-9][a-z0-9_-]*$/, { message: 'invalid_id' })
      // `chat-*` is `chatActorFor`'s namespace (`mission:chat-<platform>`); pinned by `charter-reserved-id.test.ts`.
      .refine((id) => !id.startsWith('chat-'), { message: 'reserved_id' }),
    title: z.string().min(1),
    personality: z
      .string({ error: 'personality_required' })
      .min(1, { error: 'personality_required' }),
    outcome: z.string().min(1),
    north_star: z
      .object({ metric: z.string().min(1), target: z.number().finite() })
      .strict()
      .optional(),
    level,
    mode: z.enum(['standard', 'yolo']),
    workspace: z
      .object({
        provider: z.string().min(1).optional(),
        coding_agent: z.string().min(1).default('claude'),
        // A host folder the docker box mounts read-write at /workspace/repo (G-MSN-WSFOLDER, ADR 0016).
        // Vetted on the host by `vetWorkspaceFolder` (wiring); the charter only says which folder.
        folder: z.string().min(1).optional(),
        // The docker box's network (G-MSN-WSNET, ADR 0017). Absent reads as `open` (`workspaceNetworkOf`); `none`
        // is the opt-out. A non-owner may not loosen `none` to `open` (`changedOwnerOnlyFields`).
        network: z.enum(['none', 'open']).optional(),
      })
      .strict()
      .prefault({}),
    versions: z
      .array(z.object({ id: z.string().min(1), done_when: z.string().min(1) }).strict())
      .min(1),
    initiatives: z.array(z.string().min(1)).optional(),
    grant: Grant,
    cadence: z
      .object({
        report: z
          .string()
          .refine((s) => s === 'on_change' || HH_MM.test(s), {
            message: 'must be HH:MM or on_change',
          })
          .optional(),
        milestone: z.string().min(1).optional(),
        retro: z.string().min(1).optional(),
        timezone: z.string().min(1).refine(isIanaZone, { message: 'charter_invalid' }).optional(),
      })
      .strict()
      .optional(),
    triggers: z.array(Trigger).optional(),
    canary: CharterCanarySchema.optional(),
    self_schedule: z
      .object({ max_pending: z.number().int().min(1).max(20) })
      .strict()
      .optional(),
    stop: z
      .object({
        ends_on: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'must be YYYY-MM-DD' })
          .refine(isCalendarDate, { message: 'ends_on_invalid' }),
        plateau_days: z.number().int().positive().optional(),
      })
      .strict(),
    breaker: z
      .object({
        failed_deploys_24h: z.number().int().positive().optional(),
        reverts_24h: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    delivery: z.object({ owner_channel: OwnerChannel }).strict().optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    const classes = (c.grant.hardline_allowed ?? []).map((h) => h.class);
    if (new Set(classes).size !== classes.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['grant', 'hardline_allowed'],
        message: 'hardline_class_duplicate',
      });
    }
    const spend = c.grant.spend;
    if (spend?.usd_per_goal !== undefined && spend.usd_per_goal > spend.usd_per_day) {
      ctx.addIssue({
        code: 'custom',
        path: ['grant', 'spend', 'usd_per_goal'],
        message: 'goal_cap_above_day',
      });
    }
    const allow = c.grant.network?.allow ?? [];
    for (const d of c.grant.deploy ?? []) {
      if (!('local' in d)) continue;
      const port = d.local.port;
      if (!allow.includes(`localhost:${port}`) && !allow.includes(`127.0.0.1:${port}`)) {
        ctx.addIssue({
          code: 'custom',
          path: ['grant', 'deploy'],
          message: 'deploy_port_not_in_network_allow',
        });
      }
    }
  });

/** The parsed shape must stay assignable to the contract in `@ethosagent/types`. */
type Parsed = z.infer<typeof MissionCharterSchema>;
export const asContract = (c: Parsed): MissionCharter => c;

export interface CharterIssue {
  path: string;
  /** A refusal code (`yolo_not_allowed`, ...) or `invalid` for a plain schema failure. */
  code: string;
  message: string;
}

export type ParsedCharter =
  | { ok: true; charter: MissionCharter }
  | { ok: false; issues: CharterIssue[] };

const CODE = /^[a-z][a-z0-9_]*$/;

export interface ParseCharterOptions {
  /** What a leading `~` in `grant.git.remote` becomes. Default: the process owner's home. */
  home?: string;
}

/**
 * `~` and `~/x` in `grant.git.remote` become the owner's home. Done here, once, for every consumer of
 * a parsed charter (save, load, revalidate): the grant gate compares normalized absolute paths and
 * never expands anything (`gitCovers`). `~user/x` is left alone and so covers nothing. Pinned by
 * `charter-git-remote-home.test.ts`.
 */
function expandGitRemoteHome(charter: MissionCharter, home: string): MissionCharter {
  const git = charter.grant.git;
  if (git === undefined || !(git.remote === '~' || git.remote.startsWith('~/'))) return charter;
  const rest = git.remote.slice(1);
  return { ...charter, grant: { ...charter.grant, git: { ...git, remote: `${home}${rest}` } } };
}

/** Parse YAML text and validate it against `MissionCharterSchema`. */
export function parseCharter(text: string, opts: ParseCharterOptions = {}): ParsedCharter {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, issues: [{ path: '(root)', code: 'charter_unparseable', message }] };
  }
  return validateCharter(doc, opts);
}

export function validateCharter(doc: unknown, opts: ParseCharterOptions = {}): ParsedCharter {
  const r = MissionCharterSchema.safeParse(doc);
  if (r.success) {
    return { ok: true, charter: expandGitRemoteHome(asContract(r.data), opts.home ?? homedir()) };
  }
  return {
    ok: false,
    issues: r.error.issues.map((i) => ({
      path: i.path.map(String).join('.') || '(root)',
      code: CODE.test(i.message) ? i.message : 'invalid',
      message: i.message,
    })),
  };
}

export interface ConstitutionCheckEnv {
  /** The machine's default sandbox provider, used when the charter names none. */
  defaultSandboxProvider?: string | undefined;
  /**
   * Save-time clock. When set, `stop.ends_on` must not be in the past and at most 5 years ahead.
   * Left unset on load (`revalidate`): an elapsed `ends_on` is the mission's end, not an invalid charter.
   */
  now?: Date | undefined;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code never sets it. */
  maxAvailableLevel?: number | undefined;
  /** The host's zone for a charter without `cadence.timezone`; defaults to the process zone. */
  timeZone?: string | undefined;
}

/** The process's IANA zone: the fallback when a charter names none. */
export const hostTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * `YYYY-MM-DD` of `now` in the charter's zone (`cadence.timezone`, else `hostZone`). The one rule
 * for "today" against `stop.ends_on`: used by the save check (`checkCharterAgainstConstitution`)
 * and the runner's end-of-mission move (`MissionRunner`, `#endIfPast`); pinned by `ends-on.test.ts`.
 */
export function charterToday(
  charter: Pick<MissionCharter, 'cadence'>,
  now: Date,
  hostZone: string,
): string {
  return localDay(now, charter.cadence?.timezone ?? hostZone);
}

const MAX_YEARS_AHEAD = 5;

/**
 * The highest charter level this release can run (owner decision: 3). Level 0 plans and reports;
 * level 1 adopts briefs into goals and opens pull requests or pushes to a granted local bare repo
 * (P2, Task 2.5c); levels 2 and 3 widen the grant classes the per-call gate allows. Level 4 is not
 * available, so a charter that asks for it is refused at save, on load, in preflight and per call
 * instead of saved as a promise nothing keeps.
 * Enforcer: `checkCharterAgainstConstitution`; pinned by `charter-level-cap.test.ts` and, per call,
 * `mission-act-guard.test.ts`.
 */
export const MAX_AVAILABLE_LEVEL = 3;
const LEVEL_NOT_AVAILABLE_MESSAGE =
  'only levels 0 to 3 are available in this release; level 4 is not available';

/**
 * Checks a valid charter against the operator's ceilings. Runs in `MissionCharterService.save`
 * before any write and on every load (`revalidate`). Pinned by `charter-schema.test.ts` and
 * `charter-yolo-gate.test.ts`.
 */
export function checkCharterAgainstConstitution(
  charter: MissionCharter,
  constitution: Constitution,
  env: ConstitutionCheckEnv = {},
): CharterIssue[] {
  const m = constitution.missions;
  const out: CharterIssue[] = [];
  const add = (path: string, code: string, message: string) => out.push({ path, code, message });
  if (m?.enabled !== true) add('missions.enabled', 'missions_disabled', 'missions are disabled');
  if (charter.mode === 'yolo' && m?.allowYolo !== true) {
    add('mode', 'yolo_not_allowed', 'mode yolo needs constitution missions.allowYolo: true');
  }
  if (charter.level > (env.maxAvailableLevel ?? MAX_AVAILABLE_LEVEL)) {
    add('level', 'level_not_available', LEVEL_NOT_AVAILABLE_MESSAGE);
  }
  if (m?.maxLevel !== undefined && charter.level > m.maxLevel) {
    add(
      'level',
      'level_above_ceiling',
      `level ${charter.level} is above missions.maxLevel ${m.maxLevel}`,
    );
  }
  if (env.now !== undefined) {
    // Compared as `YYYY-MM-DD` strings: both sides are local dates, never instants.
    const today = charterToday(charter, env.now, env.timeZone ?? hostTimeZone());
    const limitDate = new Date(`${today}T00:00:00Z`);
    limitDate.setUTCFullYear(limitDate.getUTCFullYear() + MAX_YEARS_AHEAD);
    const limit = limitDate.toISOString().slice(0, 10);
    if (charter.stop.ends_on < today) {
      add('stop.ends_on', 'ends_on_in_past', `${charter.stop.ends_on} is in the past`);
    } else if (charter.stop.ends_on > limit) {
      add('stop.ends_on', 'ends_on_too_far', `${charter.stop.ends_on} is more than 5 years ahead`);
    }
  }
  // An absent `spend` grants nothing, so it counts as 0 against the ceiling (never "skip").
  const perDay = charter.grant.spend?.usd_per_day ?? 0;
  if (m?.maxUsdPerDay !== undefined && perDay > m.maxUsdPerDay) {
    add(
      'grant.spend.usd_per_day',
      'spend_above_ceiling',
      `${perDay} is above missions.maxUsdPerDay ${m.maxUsdPerDay}`,
    );
  }
  if (
    charter.level >= 1 &&
    charter.workspace?.provider === undefined &&
    env.defaultSandboxProvider === undefined
  ) {
    add(
      'workspace.provider',
      'workspace_provider_required',
      'level 1 and up needs workspace.provider or a default sandbox provider',
    );
  }
  return out;
}

type Widenable = Pick<MissionCharter, 'level' | 'mode' | 'grant'> &
  Partial<Pick<MissionCharter, 'workspace'>>;
/** Baseline for a new mission: nothing granted. */
export const EMPTY_BASELINE: Widenable = { level: 0, mode: 'standard', grant: {} };

function widerValue(before: unknown, after: unknown): boolean {
  if (after === undefined) return false;
  if (before === undefined) return true;
  if (typeof after === 'number') return typeof before !== 'number' || after > before;
  if (typeof after === 'boolean') return after && before !== true;
  if (Array.isArray(after)) {
    const had = new Set((Array.isArray(before) ? before : []).map((x) => JSON.stringify(x)));
    return after.some((x) => !had.has(JSON.stringify(x)));
  }
  if (typeof after === 'object' && after !== null) {
    const b = typeof before === 'object' && before !== null ? before : {};
    return Object.entries(after).some(([k, v]) => widerValue(Reflect.get(b, k), v));
  }
  return JSON.stringify(before) !== JSON.stringify(after);
}

function widerHardline(before: Widenable['grant'], after: Widenable['grant']): boolean {
  const caps = new Map((before.hardline_allowed ?? []).map((h) => [h.class, h.max_usd]));
  return (after.hardline_allowed ?? []).some((h) => h.max_usd > (caps.get(h.class) ?? 0));
}

/** What one goal may spend when `grant.spend.usd_per_goal` is absent. */
export const DEFAULT_GOAL_USD = 3;

/**
 * The most one goal runs under: `usd_per_goal` clamped to `one_off_max_usd`, else `DEFAULT_GOAL_USD` clamped
 * to `usd_per_day` and `one_off_max_usd`; the bridge may start it with less (`sizeGoalHold`, the budget left).
 * No spend block keeps the default, so the budget check
 * still refuses the goal (a cap of 0 would pass it). Pinned by `charter-goal-cap.test.ts`.
 */
export function goalCapUsd(grant: { spend?: MissionGrantSpend | undefined } | undefined): number {
  const s = grant?.spend;
  if (s === undefined) return DEFAULT_GOAL_USD;
  const oneOff = s.one_off_max_usd ?? Number.POSITIVE_INFINITY;
  // Clamped, not refused (finding 2): a live charter with usd_per_goal over one_off_max_usd keeps loading,
  // and its goals hold what one spend may take instead of being refused `one_off_cap` forever.
  if (s.usd_per_goal !== undefined) return Math.min(s.usd_per_goal, oneOff);
  return Math.min(DEFAULT_GOAL_USD, s.usd_per_day, oneOff);
}

/**
 * `estimateUsd` for a mission goal: its cap from the mission's charter. It becomes the goal's
 * `maxCostUsd` and its budget hold (`ActBridge`); wiring binds it in `composeMissions`.
 */
export const goalEstimateUsd = (_item: unknown, charter?: MissionCharter): number =>
  goalCapUsd(charter?.grant);

type MissionGrantSpend = NonNullable<MissionCharter['grant']['spend']>;

/**
 * See the header: an absent `spend` block grants nothing (dropping it narrows, adding one widens);
 * inside a block, removing `usd_total` or `one_off_max_usd` or raising any of the three widens, and
 * adding or lowering one narrows.
 */
function widerSpend(before: Widenable['grant']['spend'], after: Widenable['grant']['spend']) {
  if (after === undefined) return false;
  if (before === undefined) return true;
  if (after.usd_per_day > before.usd_per_day) return true;
  // The per-goal cap as it applies (absent = the default), so adding one above the default widens.
  if (goalCapUsd({ spend: after }) > goalCapUsd({ spend: before })) return true;
  for (const k of ['usd_total', 'one_off_max_usd'] as const) {
    const b = before[k];
    const a = after[k];
    if (b !== undefined && (a === undefined || a > b)) return true;
  }
  return false;
}

/**
 * What a save widens: level up, mode to yolo, or any grant key that reaches further. Conservative:
 * a changed list entry (a rewritten deploy project list, say) counts as wider. Limitation: a
 * pure narrowing that rewrites a list entry is also flagged and needs the owner.
 */
export function describeWidening(before: Widenable, after: Widenable): string[] {
  const out: string[] = [];
  if (after.level > before.level) out.push(`level ${before.level} -> ${after.level}`);
  if (after.mode === 'yolo' && before.mode !== 'yolo') out.push('mode -> yolo');
  const { hardline_allowed: _a, spend: afterSpend, ...afterRest } = after.grant;
  const { hardline_allowed: _b, spend: beforeSpend, ...beforeRest } = before.grant;
  for (const [k, v] of Object.entries(afterRest)) {
    if (widerValue(Reflect.get(beforeRest, k), v)) out.push(`grant.${k}`);
  }
  if (widerSpend(beforeSpend, afterSpend)) out.push('grant.spend');
  if (widerHardline(before.grant, after.grant)) out.push('grant.hardline_allowed');
  // G-MSN-WSNET (review L2): `workspace.network` none -> open (or absent, which reads as open) loosens the box.
  if (workspaceNetworkOf(before) === 'none' && workspaceNetworkOf(after) === 'open') {
    out.push('workspace.network');
  }
  return out;
}

const GRANT_LABELS: Readonly<Record<string, string>> = {
  github: 'Repos',
  git: 'Git remote',
  deploy: 'Deploy targets',
  services: 'Services',
  spend: 'Spend per day',
  hardline_allowed: 'Irreversible classes that may go ahead',
  network: 'Network',
};

/** One row of the owner's widening diff: what changes, in words a person reads. */
export interface CharterDiffRow {
  label: string;
  before: string;
  after: string;
}

/**
 * What a save changes, for the owner to confirm (D16): `widens` is `describeWidening`'s list (empty
 * for a pure narrowing), `rows` every changed level, mode and permission as before and after, and
 * `stillAsks` the irreversible classes the mission still has to ask about.
 */
export interface CharterDiff {
  widens: string[];
  rows: CharterDiffRow[];
  stillAsks: string[];
}

function plainGrant(key: string, value: unknown): string {
  if (value === undefined) return 'none';
  if (key === 'spend' && typeof value === 'object' && value !== null) {
    const s = value as {
      usd_per_day?: number;
      usd_total?: number;
      one_off_max_usd?: number;
      usd_per_goal?: number;
    };
    const parts = [`$${s.usd_per_day ?? 0} a day`];
    if (s.usd_per_goal !== undefined) parts.push(`$${s.usd_per_goal} per goal`);
    if (s.usd_total !== undefined) parts.push(`$${s.usd_total} in total`);
    if (s.one_off_max_usd !== undefined) parts.push(`$${s.one_off_max_usd} at once`);
    return parts.join(', ');
  }
  const text = canonicalJson(value);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/**
 * The change a save makes, as rows the owner reads before confirming. Same baseline rules as the
 * save (the caller passes the lower of file and row). Pinned by `charter-widen-confirm.test.ts`.
 */
export function describeCharterDiff(before: Widenable, after: Widenable): CharterDiff {
  const rows: CharterDiffRow[] = [];
  if (before.level !== after.level) {
    rows.push({
      label: 'What it may do',
      before: LEVEL_LABELS[before.level].label,
      after: LEVEL_LABELS[after.level].label,
    });
  }
  if (before.mode !== after.mode) {
    rows.push({
      label: 'How it decides',
      before: MODE_LABELS[before.mode].label,
      after: MODE_LABELS[after.mode].label,
    });
  }
  const keys = new Set([...Object.keys(before.grant), ...Object.keys(after.grant)]);
  for (const k of [...keys].sort()) {
    const b: unknown = Reflect.get(before.grant, k);
    const a: unknown = Reflect.get(after.grant, k);
    if (canonicalJson(b) === canonicalJson(a)) continue;
    rows.push({ label: GRANT_LABELS[k] ?? k, before: plainGrant(k, b), after: plainGrant(k, a) });
  }
  if (workspaceNetworkOf(before) !== workspaceNetworkOf(after)) {
    rows.push({
      label: 'Box network',
      before: workspaceNetworkOf(before),
      after: workspaceNetworkOf(after),
    });
  }
  const allowed = new Set((after.grant.hardline_allowed ?? []).map((h) => h.class));
  return {
    widens: describeWidening(before, after),
    rows,
    stillAsks: IRREVERSIBLE_CLASSES.filter((c) => !allowed.has(c)).map((c) => c.replace(/_/g, ' ')),
  };
}

/** Charter keys a non-owner may change; level, mode and grant may only narrow (`describeWidening`). */
const NON_OWNER_FREE_KEYS = new Set([
  'title',
  'outcome',
  'north_star',
  'versions',
  'cadence',
  'level',
  'mode',
  'grant',
  'id',
  'personality',
]);

/** Stable JSON: object keys sorted, so equal values hash equal. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const withoutNetwork = (w: unknown): unknown => {
  if (typeof w !== 'object' || w === null) return w;
  const { network: _network, ...rest } = w as Record<string, unknown>;
  return rest;
};

/**
 * The mission box's network (G-MSN-WSNET, ADR 0017): `workspace.network`, and `open` when the field is
 * absent (the owner's default). Only `open` and `none` exist.
 */
export function workspaceNetworkOf(charter: Pick<MissionCharter, 'workspace'>): 'none' | 'open' {
  return charter.workspace?.network ?? 'open';
}

/**
 * Fields a non-owner may not touch: every charter key outside `NON_OWNER_FREE_KEYS` that differs
 * from `before`, plus any change to `grant.hardline_allowed`. `before` is null for a new
 * mission: then `stop` (required) and `workspace` are not counted as set (a draft does not run until the
 * owner confirms it, D16), except `workspace.folder`, which counts (pinned by
 * `__tests__/charter-workspace-folder-owner.test.ts`); every other owner-only field set on creation counts. `personality`
 * is the reassign flow's, `id` is the mission's identity.
 */
export function changedOwnerOnlyFields(before: MissionCharter | null, after: MissionCharter) {
  const out: string[] = [];
  const keys = new Set([...Object.keys(after), ...Object.keys(before ?? {})]);
  for (const k of keys) {
    if (NON_OWNER_FREE_KEYS.has(k)) continue;
    let was: unknown = before === null ? undefined : Reflect.get(before, k);
    let now: unknown = Reflect.get(after, k);
    if (before === null && k === 'stop') was = after.stop;
    if (before === null && k === 'workspace' && after.workspace !== undefined) {
      // `workspace.folder` is owner-only even at creation (G-MSN-WSFOLDER, review 6 H1: a model actor must not
      // aim the live mount); the rest of `workspace` is not counted as set on a draft.
      const { folder: _folder, ...rest } = after.workspace;
      was = rest;
    }
    if (k === 'workspace') {
      // `workspace.network` is judged on its own below (G-MSN-WSNET): only LOOSENING it is owner-only.
      was = withoutNetwork(was);
      now = withoutNetwork(now);
      const loosened =
        before !== null &&
        workspaceNetworkOf(before) === 'none' &&
        workspaceNetworkOf(after) === 'open';
      if (loosened) {
        out.push(k);
        continue;
      }
    }
    if (canonicalJson(was) !== canonicalJson(now)) out.push(k);
  }
  const hl = (c: MissionCharter | null) => canonicalJson(c?.grant.hardline_allowed ?? []);
  if (hl(before) !== hl(after)) out.push('grant.hardline_allowed');
  return out;
}
