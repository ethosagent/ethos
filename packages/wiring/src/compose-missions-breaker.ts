import {
  type MissionAudit,
  type MissionCharterService,
  MissionCircuitBreaker,
  type MissionDecisionService,
  type MissionNotify,
  type MissionStateMachine,
  parseMissionOwnerChannel,
} from '@ethosagent/mission-runner';
import type { Constitution, MissionStoreNoUpdate } from '@ethosagent/types';

// The circuit breaker's binding (plan missions Task 3.3). `createBreakerPass` returns one function the
// mission tick calls under its write lock, after `MissionRunner.tick`: it runs `MissionCircuitBreaker.check`
// for every active mission, so a failed deploy or a canary rollback that settled since the last tick is
// seen at the next one. A throw for one mission is logged and the others still run.
// Sends happen after the lock: the pass stores every trip (events, the demotion) and only QUEUES the
// report card and the FYI card; it returns the function that sends them, which the tick calls after
// `lock.release()`, next to `flushReports` (`MissionDecisionService.deferDelivery` queues the FYI).
// Pinned by `__tests__/compose-missions-breaker.test.ts`, "no send happens while the lock is held".
// The grant gate's side of the pause (`class_paused_by_breaker`) is bound in compose-missions-act.ts.
// Limitations: the check runs on the tick, not at the moment a deploy settles, so a third bad deploy in
// the same tick interval is not stopped by the breaker. The failed-deploy trip only fires once Task
// 3.2's deploy tool, canary and exec are bound; today only reverts_24h can trip.

export interface BreakerPassDeps {
  built: () => {
    view: MissionStoreNoUpdate;
    machine: MissionStateMachine;
    audit: MissionAudit;
    questions: MissionDecisionService;
    charters: Pick<MissionCharterService, 'load'>;
  };
  constitution: () => Promise<Constitution>;
  notify: () => MissionNotify | undefined;
  /** One write transaction on the audit's store handle (`MissionStore.atomic`). */
  atomic?: <T>(fn: () => T) => T;
  warn: (message: string) => void;
}

/** Sends the cards a pass queued. Call it with the write lock released; it never throws. */
export type BreakerSends = () => Promise<void>;

export function createBreakerPass(d: BreakerPassDeps): () => Promise<BreakerSends> {
  const queued: Array<() => Promise<void>> = [];
  // Built once per opened ledger (`built()` returns the same object until it is disposed), not per tick.
  let cached: { key: object; breaker: MissionCircuitBreaker } | undefined;
  const breakerOf = (b: ReturnType<BreakerPassDeps['built']>): MissionCircuitBreaker => {
    if (cached?.key === b) return cached.breaker;
    const breaker = new MissionCircuitBreaker({
      store: b.view,
      machine: b.machine,
      audit: b.audit,
      questions: b.questions.deferDelivery(queued),
      constitution: d.constitution,
      charter: (id) => b.charters.load(id),
      ...(d.atomic ? { atomic: d.atomic } : {}),
      report: async (mission, text) => {
        const raw = (await b.charters.load(mission.id))?.delivery?.owner_channel;
        const channel = parseMissionOwnerChannel(raw ?? 'local');
        if (channel === null || channel.kind === 'local') return;
        queued.push(async () => {
          await d.notify()?.({ platform: channel.platform, chatId: channel.chatId }, text);
        });
      },
    });
    cached = { key: b, breaker };
    return breaker;
  };
  return async () => {
    const b = d.built();
    const breaker = breakerOf(b);
    for (const m of b.view.listMissions({ state: 'active' })) {
      try {
        await breaker.check(m.id);
      } catch (err) {
        d.warn(`mission ${m.id} breaker: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const batch = queued.splice(0);
    return async () => {
      for (const send of batch) {
        try {
          await send();
        } catch (err) {
          d.warn(`breaker send: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
  };
}
