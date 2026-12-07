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
// The grant gate's side of the pause (`class_paused_by_breaker`) is bound in compose-missions-act.ts.
// Limitation: the check runs on the tick, not at the moment a deploy settles, so a third bad deploy in
// the same tick interval is not stopped by the breaker; the deploy tool's own canary still rolls it back.
// The breaker itself is pinned by mission-runner `circuit-breaker.test.ts`; this binding has no test of
// its own yet (limitation), only the typecheck.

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
  warn: (message: string) => void;
}

export function createBreakerPass(d: BreakerPassDeps): () => Promise<void> {
  return async () => {
    const b = d.built();
    const breaker = new MissionCircuitBreaker({
      store: b.view,
      machine: b.machine,
      audit: b.audit,
      questions: b.questions,
      constitution: d.constitution,
      charter: (id) => b.charters.load(id),
      report: async (mission, text) => {
        const raw = (await b.charters.load(mission.id))?.delivery?.owner_channel;
        const channel = parseMissionOwnerChannel(raw ?? 'local');
        if (channel === null || channel.kind === 'local') return;
        await d.notify()?.({ platform: channel.platform, chatId: channel.chatId }, text);
      },
    });
    for (const m of b.view.listMissions({ state: 'active' })) {
      try {
        await breaker.check(m.id);
      } catch (err) {
        d.warn(`mission ${m.id} breaker: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
}
