import { describe, expect, it } from 'vitest';
import { ETHOS_EVENT_CATEGORIES, EthosObservability } from '../observability/ethos-observability';
import { makeFakeWriter } from './ethos-observability-fixtures';

describe('EthosObservability', () => {
  describe('typed event helpers produce the right payload', () => {
    it('recordSafetyTransition emits audit.transition with structured details', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordSafetyTransition({
        sessionId: 'sess',
        fromPersonalityId: 'a',
        toPersonalityId: 'b',
        fromSnapshotId: 's1',
        toSnapshotId: 's2',
        trigger: 'pairing.approve',
        traceId: 't1',
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        traceId: 't1',
        category: 'audit.transition',
        severity: 'info',
        details: {
          sessionId: 'sess',
          fromPersonalityId: 'a',
          toPersonalityId: 'b',
          fromSnapshotId: 's1',
          toSnapshotId: 's2',
          trigger: 'pairing.approve',
        },
      });
    });

    it('recordGroundingFinding carries the verdict, the auditor and the claim', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordGroundingFinding({
        traceId: 't1',
        code: 'contradicted',
        severity: 'warn',
        cause: '"tests pass" — run_tests exited 1',
        auditorId: 'grounding-claims',
        claim: 'all tests pass',
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        traceId: 't1',
        category: 'grounding.finding',
        severity: 'warn',
        code: 'contradicted',
        details: { auditorId: 'grounding-claims', claim: 'all tests pass' },
      });
    });

    it('recordGroundingFinding keeps an info finding countable', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      // The gated `unsupported` verdict: never shown to anyone, so this is the
      // only place it can be counted.
      obs.recordGroundingFinding({
        code: 'unsupported',
        severity: 'info',
        auditorId: 'grounding-claims',
      });

      expect(events[0]).toMatchObject({ category: 'grounding.finding', severity: 'info' });
      expect(events[0]?.details).toEqual({ auditorId: 'grounding-claims' });
    });

    it('recordWatcherDecision picks severity by decision when not overridden', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);

      obs.recordWatcherDecision({ traceId: 't1', decision: 'pause', code: 'rule-a' });
      obs.recordWatcherDecision({ traceId: 't2', decision: 'terminate', code: 'rule-b' });

      expect(events[0]).toMatchObject({ category: 'audit.watcher', severity: 'warn' });
      expect(events[1]).toMatchObject({ category: 'audit.watcher', severity: 'critical' });
    });

    it('recordSafetyBlock defaults severity to warn', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordSafetyBlock({ traceId: 't1', code: 'tool_blocked', cause: 'denied' });

      expect(events[0]).toMatchObject({
        category: 'audit.block',
        severity: 'warn',
        code: 'tool_blocked',
        cause: 'denied',
      });
    });

    it('recordError defaults severity to error', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordError({ code: 'EBOOM', cause: 'kaboom' });

      expect(events[0]).toMatchObject({
        category: 'error',
        severity: 'error',
        code: 'EBOOM',
        cause: 'kaboom',
      });
    });

    it('recordHeartbeatDecision emits heartbeat.decision with structured details', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordHeartbeatDecision({
        personalityId: 'ops',
        jobId: 'disk-watch',
        decision: 'escalate',
        delivered: true,
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: 'heartbeat.decision',
        severity: 'info',
        details: {
          personalityId: 'ops',
          jobId: 'disk-watch',
          decision: 'escalate',
          delivered: true,
        },
      });
    });

    it('recordHeartbeatDecision records a skipped occurrence (UBP-027)', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordHeartbeatDecision({ jobId: 'daily', decision: 'missed', delivered: false });
      obs.recordHeartbeatDecision({ jobId: 'triage', decision: 'overlap-skip', delivered: false });
      obs.recordHeartbeatDecision({
        jobId: 'check-in',
        decision: 'inactive-hours-skip',
        delivered: false,
      });
      expect(events.map((e) => e.details)).toMatchObject([
        { jobId: 'daily', decision: 'missed' },
        { jobId: 'triage', decision: 'overlap-skip' },
        { jobId: 'check-in', decision: 'inactive-hours-skip' },
      ]);
    });

    it('recordEvalRegression emits eval.regression — warn for soft, error for hard (plan 02 D16)', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      expect(ETHOS_EVENT_CATEGORIES).toContain('eval.regression');
      const base = { runId: 'run-7', suiteId: 'engineer', delta: -0.04, ciUpper: -0.01 };
      obs.recordEvalRegression({ ...base, severity: 'soft', changed: [] });
      obs.recordEvalRegression({ ...base, severity: 'hard', delta: -0.15, changed: ['model'] });
      expect(events).toMatchObject([
        {
          category: 'eval.regression',
          severity: 'warn',
          code: 'soft',
          details: { ...base, severity: 'soft', changed: [] },
        },
        {
          category: 'eval.regression',
          severity: 'error',
          code: 'hard',
          details: { ...base, severity: 'hard', delta: -0.15, changed: ['model'] },
        },
      ]);
      expect(Object.keys(events[0]?.details ?? {}).sort()).toEqual([
        'changed',
        'ciUpper',
        'delta',
        'runId',
        'severity',
        'suiteId',
      ]);
    });

    it('recordStorageRowIssue emits storage.row_issue at warn with metadata only', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      expect(ETHOS_EVENT_CATEGORIES).toContain('storage.row_issue');
      obs.recordStorageRowIssue({
        table: 'messages',
        id: 'm1',
        column: 'tool_calls',
        reason: 'invalid_json',
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: 'storage.row_issue',
        severity: 'warn',
        details: { table: 'messages', id: 'm1', column: 'tool_calls', reason: 'invalid_json' },
      });
      expect(Object.keys(events[0]?.details ?? {}).sort()).toEqual([
        'column',
        'id',
        'reason',
        'table',
      ]);
    });

    it('recordDecisionToolCall emits decision.tool — info on ok, warn otherwise (decision-tool D7)', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      expect(ETHOS_EVENT_CATEGORIES).toContain('decision.tool');
      obs.recordDecisionToolCall({
        provider: 'typesafe',
        model: 'jev-1.13.0',
        latencyMs: 412,
        inputTokens: 900,
        questionCount: 2,
        outcome: 'ok',
        estimatedCostUsd: 0.001,
        personalityId: 'swing-trader',
        sessionId: 's1',
      });
      obs.recordDecisionToolCall({
        provider: 'typesafe',
        latencyMs: 2001,
        inputTokens: 0,
        questionCount: 1,
        outcome: 'timeout',
        estimatedCostUsd: 0,
      });

      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        category: 'decision.tool',
        severity: 'info',
        code: 'ok',
        details: {
          provider: 'typesafe',
          model: 'jev-1.13.0',
          latencyMs: 412,
          inputTokens: 900,
          questionCount: 2,
          estimatedCostUsd: 0.001,
          personalityId: 'swing-trader',
          sessionId: 's1',
        },
      });
      expect(events[1]).toMatchObject({
        category: 'decision.tool',
        severity: 'warn',
        code: 'timeout',
      });
    });

    it.each([
      ['recordChannelAllow', 'channel.allow'],
      ['recordChannelDeny', 'channel.deny'],
      ['recordChannelPairing', 'channel.pairing'],
      ['recordSkillScan', 'install.scan'],
      ['recordInstallEvent', 'install.event'],
      ['recordCompaction', 'audit.compaction'],
      ['recordToolRepair', 'tool.repair'],
      ['recordInjectionFlag', 'audit.injection_flag'],
      ['recordRedacted', 'audit.redacted'],
    ] as const)('%s emits category %s', (method, category) => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer) as unknown as Record<
        string,
        (opts: { code?: string }) => void
      >;
      obs[method]?.({ code: 'k' });
      expect(events[0]?.category).toBe(category);
    });
  });
});
