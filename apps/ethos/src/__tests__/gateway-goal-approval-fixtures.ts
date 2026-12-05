import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultPersonalityRegistry } from '@ethosagent/core';
import type { Gateway } from '@ethosagent/gateway';
import type {
  ApprovalDecisionEvent,
  ExecutableCheck,
  Goal,
  GoalCheckDraft,
  PlatformAdapter,
  VerifierSpec,
} from '@ethosagent/types';
import { canonicalJson, goalChecksCardId, sha256Hex } from '@ethosagent/wiring';
import { afterAll, afterEach, beforeAll, vi } from 'vitest';
import { wireApprovalFlow } from '../commands/gateway-approval';

export let stateDir: string;

export let previousStateDir: string | undefined;

beforeAll(async () => {
  // `wireApprovalFlow`'s audit sink opens the process-wide observability store lazily.
  stateDir = await mkdtemp(join(tmpdir(), 'ethos-gateway-goal-approval-'));
  previousStateDir = process.env.ETHOS_STATE_DIR;
  process.env.ETHOS_STATE_DIR = stateDir;
});

afterAll(async () => {
  if (previousStateDir === undefined) delete process.env.ETHOS_STATE_DIR;
  else process.env.ETHOS_STATE_DIR = previousStateDir;
  await rm(stateDir, { recursive: true, force: true });
});

afterEach(() => vi.restoreAllMocks());

export const STRONG: Extract<ExecutableCheck, { kind: 'command' }> = {
  id: 'c1',
  kind: 'command',
  description: 'prints ok',
  run: 'echo ok',
  stdout: { op: 'contains', value: 'ok' },
};

export const T2_CHECK: Extract<ExecutableCheck, { kind: 'sql' }> = {
  id: 's1',
  kind: 'sql',
  description: 'row exists',
  driver: 'sqlite',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
  dsn: '${secrets:DB}',
  query: 'select 1',
  expect: { op: 'equals', value: '1' },
};

export const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});

export const draftOf = (s: VerifierSpec): GoalCheckDraft => ({
  goalId: 'g_01',
  rev: 2,
  spec: s,
  draftSha256: sha256Hex(canonicalJson(s)),
  draftedBy: 'agent',
  notes: null,
  createdAt: 1,
});

export const goal = {
  id: 'g_01',
  title: 'ship it',
  status: 'awaiting_approval',
} as unknown as Goal;

/** An approval-capable Slack adapter whose click handler the test can fire. */
export function cardAdapter(botKey = 'bot-a') {
  let click: ((e: ApprovalDecisionEvent) => void) | undefined;
  const postApprovalCard = vi.fn(async (_: unknown) => ({ messageTs: '111.222' }));
  const updateApprovalCard = vi.fn(async (_: unknown) => ({ ok: true as const, messageId: '1' }));
  const adapter = {
    id: `slack:${botKey}`,
    botKey,
    postApprovalCard,
    updateApprovalCard,
    onApprovalDecision: (h: (e: ApprovalDecisionEvent) => void) => {
      click = h;
    },
  } as unknown as PlatformAdapter;
  return {
    adapter,
    postApprovalCard,
    updateApprovalCard,
    click: (e: ApprovalDecisionEvent) => click?.(e),
  };
}

export function flowWith(
  adapter: PlatformAdapter | PlatformAdapter[],
  goalReview?: {
    decideApproval: (
      e: ApprovalDecisionEvent & { platform: string },
    ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  },
) {
  const sendTo = vi.fn(async () => ({ ok: true }));
  const sendVia = vi.fn(async (_botKey: string, _chatId: string, _text: string) => ({ ok: true }));
  const gateway = {
    onLaneStop: () => () => {},
    resolveApprovalRoute: () => undefined,
    sendTo,
    sendVia,
  } as unknown as Gateway;
  const flow = wireApprovalFlow(gateway, [], [adapter].flat(), {
    personalities: new DefaultPersonalityRegistry(),
    getProvider: async () => {
      throw new Error('no provider');
    },
    model: 'm',
    ownerFor: () => undefined,
    executionPostureFor: () => undefined,
    usageMeter: { meter: (p) => p },
    ...(goalReview ? { goalReview } : {}),
  });
  return { flow, sendTo, sendVia };
}

export const CARD = goalChecksCardId('g_01', draftOf(spec(STRONG)));

export const click = (over: Partial<ApprovalDecisionEvent> = {}): ApprovalDecisionEvent => ({
  approvalId: CARD,
  decision: 'allow',
  decidedBy: 'U1',
  channelId: 'C1',
  messageTs: '111.222',
  ...over,
});

export const settle = () => new Promise((r) => setTimeout(r, 20));
