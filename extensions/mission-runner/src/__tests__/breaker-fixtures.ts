// Shared world of the circuit breaker tests (`circuit-breaker.test.ts`, `circuit-breaker-resume.test.ts`):
// a real store, machine, ledger, audit and decision service, with an injected clock.

import type { Mission, MissionActionClass, MissionCharter } from '@ethosagent/types';
import { MissionCircuitBreaker } from '../act/circuit-breaker';
import { createMissionStateMachine } from '../state-machine';
import { createMissionStoreView } from '../store-view';
import { MissionDecisionService, type QuestionDelivery } from '../tell/questions';
import { OPEN_CONSTITUTION } from './fixtures';
import { input, ledgerSetup } from './ledger-fixtures';

export const HOUR = 60 * 60 * 1000;

export interface WorldOpts {
  breaker?: MissionCharter['breaker'];
  /** The charter's level the breaker caps against; absent, the charter has none. */
  charterLevel?: number;
  /** Wraps the breaker's writes and the level move in `store.atomic`. */
  atomic?: boolean;
  /** Makes the breaker's own `audit.append` throw for this event kind. */
  failAppendKind?: string;
  /** Makes `questions.ask` throw. */
  askThrows?: boolean;
}

export function world(mode: 'standard' | 'yolo', opts: WorldOpts = {}) {
  const s = ledgerSetup();
  const { store, audit, ledger, clock } = s;
  const { machine } = createMissionStateMachine({ store, audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  store.updateMission('m1', { level: 3, mode });
  const view = createMissionStoreView(store);
  const cards: QuestionDelivery[] = [];
  const questions = new MissionDecisionService({
    store: view,
    audit,
    machine,
    constitution: async () => OPEN_CONSTITUTION,
    deliver: async (_m, card) => {
      cards.push(card);
    },
  });
  const reports: string[] = [];
  const breakerAudit = {
    append: (e: Parameters<typeof audit.append>[0]) => {
      if (e.kind === opts.failAppendKind) throw new Error('append failed');
      return audit.append(e);
    },
  };
  const breaker = new MissionCircuitBreaker({
    store: view,
    machine,
    audit: breakerAudit,
    questions: opts.askThrows
      ? {
          ask: async () => {
            throw new Error('ask failed');
          },
        }
      : questions,
    constitution: async () => OPEN_CONSTITUTION,
    charter: async () => ({
      breaker: opts.breaker,
      ...(opts.charterLevel !== undefined ? { level: opts.charterLevel } : {}),
    }),
    report: async (_m: Mission, text: string) => {
      reports.push(text);
    },
    ...(opts.atomic ? { atomic: <T>(fn: () => T): T => store.atomic(fn) } : {}),
    now: () => clock.t,
  });
  let n = 0;
  const act = async (
    cls: MissionActionClass,
    state: 'done' | 'failed',
    extra: Record<string, unknown> = {},
    /** The outcome the ledger stores (`resultJson`): what a diagnosis of the failure reads. */
    result?: Record<string, unknown>,
  ) => {
    n += 1;
    await ledger.run(
      input({
        class: cls,
        toolName: cls,
        target: `t${n}`,
        reversible: false,
        undoRecipe: undefined,
        idempotencyKey: `m1:b:${cls}:t${n}`,
        ...extra,
      }),
      async () => ({ state, ...(result !== undefined ? { result } : {}) }),
    );
    return store.listActions('m1').at(-1);
  };
  const failDeploy = (result?: Record<string, unknown>) => act('deploy', 'failed', {}, result);
  const events = (kind: string) => store.listEvents('m1').filter((e) => e.kind === kind);
  const mission = () => store.getMission('m1') as Mission;
  return {
    s,
    store,
    view,
    breaker,
    machine,
    questions,
    act,
    failDeploy,
    events,
    mission,
    cards,
    reports,
    clock,
  };
}

export const payloadOf = (e: { payloadJson: string } | undefined) =>
  JSON.parse(e?.payloadJson ?? '{}') as Record<string, unknown>;
