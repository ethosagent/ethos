// Shared setup for the Task 2.3b tests: a MissionAutoDecider over a fake guard and audit, plus the
// REAL danger predicate (packages/wiring/src/danger-predicate.ts) with `missionAsk` bound to it.
// Lives in wiring, not mission-runner: an extension may not import the composition root.

import {
  MissionAutoDecider,
  type MissionAutoDeciderDeps,
  STATIC_TOOL_META,
} from '@ethosagent/mission-runner';
import type {
  BeforeToolCallPayload,
  Constitution,
  MissionCharter,
  MissionGrant,
  MissionLevel,
  MissionMode,
  MissionToolMetaTable,
  PersonalityConfig,
} from '@ethosagent/types';
import { createDangerPredicate } from '../danger-predicate';

export const GRANT: MissionGrant = { github: { org: 'acme', repos: ['site'] } };

export const META: MissionToolMetaTable = {
  ...STATIC_TOOL_META,
  pr_open: {
    effect: 'class',
    classOf: (a) => ({ class: 'pr_open', target: `github:${String(a.repo)}` }),
  },
  sandbox_tool: { effect: 'none' },
  pay: {
    effect: 'class',
    classOf: (a) => ({ class: 'payment', target: 'service:pay', usd: Number(a.usd) }),
  },
};

export interface Appended {
  missionId: string;
  kind: string;
  actor: string;
  payload: Record<string, unknown>;
}

export interface SetupOptions {
  mode?: MissionMode;
  level?: MissionLevel;
  allowYolo?: boolean;
  auditThrows?: boolean;
  grant?: MissionGrant;
  /** The question port a standard-mode decider asks the owner through (Task 2.6a). */
  questions?: MissionAutoDeciderDeps['questions'];
}

export function setup(o: SetupOptions = {}) {
  const mode = o.mode ?? 'yolo';
  const level = o.level ?? 1;
  const appended: Appended[] = [];
  const charter = {
    id: 'habit-coach',
    title: 'Habit Coach',
    personality: 'engineer',
    outcome: 'A habit-coaching web app people pay for',
    level,
    mode,
    versions: [{ id: 'v0', done_when: 'sign-up works' }],
    grant: o.grant ?? GRANT,
    stop: { ends_on: '2027-03-01' },
  } satisfies MissionCharter;
  const decider = new MissionAutoDecider({
    ...(o.questions ? { questions: o.questions } : {}),
    sessionMission: (id) => (id.startsWith('goal:g1') ? 'habit-coach' : null),
    guard: {
      check: async () => ({
        ok: true,
        charter,
        mission: { id: 'habit-coach', level, mode } as never,
      }),
    },
    meta: META,
    audit: {
      append: (i) => {
        if (o.auditThrows) throw new Error('audit down');
        appended.push(i as unknown as Appended);
        return {} as never;
      },
    },
    constitution: async () =>
      ({
        missions: { enabled: true, allowYolo: o.allowYolo ?? true },
      }) as Constitution,
  });
  return { decider, appended };
}

export const person = (approvalMode: 'manual' | 'smart' | 'off'): PersonalityConfig => ({
  id: 'p',
  name: 'P',
  safety: { approvalMode },
});

export const call = (
  toolName: string,
  args: unknown = {},
  sessionId = 'goal:g1:1',
): BeforeToolCallPayload => ({ sessionId, toolCallId: 'tc', toolName, args });

/** The real predicate, `manual` mode, flagging the named tools, `missionAsk` = the decider. */
export function predicateOf(
  decider: MissionAutoDecider,
  alwaysAsk: string[],
  extra: Partial<Parameters<typeof createDangerPredicate>[0]> = {},
) {
  return createDangerPredicate({
    alwaysAsk,
    getPersonality: () => person('manual'),
    missionAsk: decider.answer,
    ...extra,
  });
}
