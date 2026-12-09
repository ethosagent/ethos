// plan missions D19: a `local` report is stored on the mission row and nothing else. Delivering it
// writes no session and no message beyond the report turn's own `mission:` session, and the
// inbox read (`listLocalReports`) touches no session store at all.
import {
  AgentLoop,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
  InMemorySessionStore,
} from '@ethosagent/core';
import {
  createMissionAuditView,
  createMissionStateMachine,
  createMissionStoreView,
  listLocalReports,
  MissionAudit,
  MissionReporter,
} from '@ethosagent/mission-runner';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import {
  c2PatternCheck,
  DOWNGRADE_REJECTION_MESSAGE,
  INJECTION_DEFENSE_PRELUDE,
  resolveDowngradedTools,
  sanitize,
  shortPatternCheck,
  wrapUntrusted,
} from '@ethosagent/safety-injection';
import { detectSecrets, redactPii, redactString } from '@ethosagent/safety-redact';
import { defaultAlwaysDeny, ScopedStorage } from '@ethosagent/storage-fs';
import type { AgentSafety, CompletionChunk, LLMProvider } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionReportTurn } from '../mission-report-turn';

const safety = (): AgentSafety => ({
  injection: {
    prelude: INJECTION_DEFENSE_PRELUDE,
    downgradeRejectionMessage: DOWNGRADE_REJECTION_MESSAGE,
    sanitize,
    wrapUntrusted,
    shortPatternCheck,
    c2PatternCheck,
    resolveDowngradedTools,
  },
  redaction: { redactPii, redactString, detectSecrets },
  scopedStorageFactory: (base, scope) =>
    new ScopedStorage(base, { ...scope, alwaysDeny: defaultAlwaysDeny() }),
  approvalPosture: { kind: 'ungated', reason: 'test fixture — no approval policy' },
});

const llm: LLMProvider = {
  name: 'canned',
  model: 'mock-model',
  maxContextTokens: 200_000,
  supportsCaching: false,
  supportsThinking: false,
  async *complete(): AsyncIterable<CompletionChunk> {
    yield { type: 'text_delta', text: 'I shipped the signup form today.' };
    yield { type: 'done', finishReason: 'end_turn' };
  },
  async countTokens() {
    return 1;
  },
};

describe('a local report delivery writes no chat session', () => {
  it('creates only the report turn session, and the inbox read adds none', async () => {
    const clock = { ms: Date.parse('2026-12-01T08:31:00Z') };
    const store = new SQLiteMissionStore(':memory:', { now: () => clock.ms });
    let n = 0;
    const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `e${++n}` });
    const { machine } = createMissionStateMachine({ store, audit });
    store.insertMission({
      id: 'm1',
      personalityId: 'engineer',
      title: 'Ship signups',
      charterPath: 'missions/m1/charter.yaml',
      charterSha256: 'a'.repeat(64),
      level: 0,
      mode: 'standard',
      traceId: 'trace-m1',
    });
    machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'cli');
    audit.append({
      missionId: 'm1',
      kind: 'action',
      actor: 'mission:m1',
      payload: { title: 'shipped the form' },
    });

    const personalities = new DefaultPersonalityRegistry();
    personalities.define({ id: 'engineer', name: 'Engineer' });
    const sessions = new InMemorySessionStore();
    const loop = new AgentLoop({
      llm,
      tools: new DefaultToolRegistry(),
      personalities,
      session: sessions,
      safety: safety(),
    });
    const view = createMissionStoreView(store);
    let r = 0;
    const reporter = new MissionReporter({
      store: view,
      audit,
      turn: createMissionReportTurn({ loop, registeredTools: () => [] }),
      notify: () => {
        throw new Error('a local report must not call the notify adapter');
      },
      now: () => new Date(clock.ms),
      timeZone: () => 'UTC',
      newId: () => `r${++r}`,
      onError: (_m, err) => {
        throw err;
      },
    });
    const mission = view.getMission('m1');
    if (mission === null) throw new Error('missing mission');
    await reporter.maybeReport(mission, {
      cadence: { report: '08:30', timezone: 'UTC' },
      delivery: { owner_channel: 'local' },
    });

    const listed = listLocalReports(view, { personalityId: 'engineer' });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.bodyMd).toContain('signup form');

    const keys = (await sessions.listSessions()).map((s) => s.key);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((k) => k.startsWith('mission:m1:report:'))).toBe(true);
    const before = keys.length;
    // Reading the inbox again creates nothing.
    listLocalReports(view, { personalityId: 'engineer' });
    expect((await sessions.listSessions()).length).toBe(before);
    store.close();
  });
});
