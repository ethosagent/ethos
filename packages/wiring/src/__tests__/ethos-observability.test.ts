import type { ObsEvent, ObservabilityWriter, RedactionPolicy } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  ETHOS_EVENT_CATEGORIES,
  ETHOS_TRACE_KINDS,
  EthosObservability,
} from '../observability/ethos-observability';

interface RecordedTrace {
  sessionId?: string;
  kind: string;
  subjectId?: string;
  snapshotId?: string;
  attrs?: Record<string, unknown>;
  redaction?: RedactionPolicy;
}

interface RecordedSpan {
  traceId: string;
  parentSpanId?: string;
  kind: string;
  name: string;
  attrs?: Record<string, unknown>;
  redaction?: RedactionPolicy;
}

function makeFakeWriter() {
  const traces: RecordedTrace[] = [];
  const spans: RecordedSpan[] = [];
  const events: Array<Omit<ObsEvent, 'eventId' | 'ts'>> = [];
  const tracesEnded: Array<{ traceId: string; status: string }> = [];
  const spansEnded: Array<{ spanId: string; status: string }> = [];
  let flushed = 0;

  let nextTraceId = 0;
  let nextSpanId = 0;

  const writer: ObservabilityWriter = {
    startTrace(opts) {
      traces.push(opts);
      const id = `trace-${++nextTraceId}`;
      return id;
    },
    endTrace(traceId, status) {
      tracesEnded.push({ traceId, status });
    },
    startSpan(opts) {
      spans.push(opts);
      return `span-${++nextSpanId}`;
    },
    endSpan(spanId, status) {
      spansEnded.push({ spanId, status });
    },
    recordEvent(event) {
      events.push(event);
    },
    flush() {
      flushed++;
    },
  };

  return { writer, traces, spans, events, tracesEnded, spansEnded, flushed: () => flushed };
}

describe('EthosObservability', () => {
  describe('vocabulary constants', () => {
    it('ETHOS_EVENT_CATEGORIES enumerates ethos categories', () => {
      // Plan: must include every event category currently emitted in ethos.
      expect(ETHOS_EVENT_CATEGORIES).toContain('error');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.transition');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.approval');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.block');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.watcher');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.injection_flag');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.redacted');
      expect(ETHOS_EVENT_CATEGORIES).toContain('audit.compaction');
      expect(ETHOS_EVENT_CATEGORIES).toContain('tool.repair');
      expect(ETHOS_EVENT_CATEGORIES).toContain('channel.pairing');
      expect(ETHOS_EVENT_CATEGORIES).toContain('channel.allow');
      expect(ETHOS_EVENT_CATEGORIES).toContain('channel.deny');
      expect(ETHOS_EVENT_CATEGORIES).toContain('install.scan');
      expect(ETHOS_EVENT_CATEGORIES).toContain('install.event');
      expect(ETHOS_EVENT_CATEGORIES).toContain('heartbeat.decision');
      expect(ETHOS_EVENT_CATEGORIES).toContain('a2a.auth');
      expect(ETHOS_EVENT_CATEGORIES).toContain('a2a.rpc');
      expect(ETHOS_EVENT_CATEGORIES).toContain('a2a.task');
      expect(ETHOS_EVENT_CATEGORIES).toContain('funnel.setup_completed');
      expect(ETHOS_EVENT_CATEGORIES).toContain('funnel.first_reply');
      expect(ETHOS_EVENT_CATEGORIES).toContain('funnel.channel_first_reply');
      expect(ETHOS_EVENT_CATEGORIES).toContain('grounding.finding');
    });

    // M-T3 (plan/phases/trust-before-reach.md Part 3) — the MCP export's
    // metadata-only audit trail. Three categories, following the `a2a.*`
    // precedent: the export server's fail-open sink maps each audit entry to
    // one of them via `recordEthosEvent`. Bodies never land here — an exported
    // turn's transcript lives in `sessions.db` under its session key.
    it('ETHOS_EVENT_CATEGORIES carries the three mcp.export.* categories', () => {
      expect(ETHOS_EVENT_CATEGORIES).toContain('mcp.export.auth');
      expect(ETHOS_EVENT_CATEGORIES).toContain('mcp.export.discovery');
      expect(ETHOS_EVENT_CATEGORIES).toContain('mcp.export.call');
    });

    it('ETHOS_TRACE_KINDS enumerates ethos trace kinds', () => {
      expect(ETHOS_TRACE_KINDS).toEqual([
        'turn',
        'mesh.handshake',
        'cron.tick',
        'channel.inbound',
        'system',
        'support.bundle',
      ]);
    });
  });

  describe('boundary translation', () => {
    it('maps personalityId → subjectId on startTurnTrace', () => {
      const { writer, traces } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.startTurnTrace({ sessionId: 'sess', personalityId: 'engineer' });

      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        sessionId: 'sess',
        kind: 'turn',
        subjectId: 'engineer',
      });
    });

    it('translates obsConfig.storeToolArgs → redaction.level', () => {
      const { writer, traces } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.startTurnTrace({
        personalityId: 'p',
        obsConfig: { storeToolArgs: 'full', redactPatterns: ['SECRET'] },
      });

      expect(traces[0]?.redaction).toEqual({ level: 'full', extraPatterns: ['SECRET'] });
    });

    it('falls back to default redaction when obsConfig is absent', () => {
      const { writer, traces } = makeFakeWriter();
      const obs = new EthosObservability(writer, { level: 'none' });
      obs.startTurnTrace({ personalityId: 'p' });

      expect(traces[0]?.redaction).toEqual({ level: 'none' });
    });

    it('default policy is { level: redacted }', () => {
      const { writer, traces } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.startTurnTrace({ personalityId: 'p' });

      expect(traces[0]?.redaction).toEqual({ level: 'redacted', extraPatterns: undefined });
    });

    it('forwards snapshotId to the writer (lands in traces.snapshot_id)', () => {
      const { writer, traces } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.startTurnTrace({ personalityId: 'p', snapshotId: 'snap-1' });

      expect(traces[0]?.snapshotId).toBe('snap-1');
      // It must NOT be hidden inside attrs — that would orphan the snapshot
      // from the perspective of retention / archive code.
      expect(traces[0]?.attrs).toBeUndefined();
    });
  });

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

  describe('funnel typed helpers (W4.1 — category + helper in the same commit)', () => {
    it('recordFunnelSetupCompleted emits funnel.setup_completed with structured details', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordFunnelSetupCompleted({
        provider: 'anthropic',
        channels: ['telegram'],
        wizardPath: 'tui',
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: 'funnel.setup_completed',
        severity: 'info',
        details: { provider: 'anthropic', channels: ['telegram'], wizardPath: 'tui' },
      });
    });

    it('recordFunnelFirstReply emits msSinceSetup, or legacy without timing', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordFunnelFirstReply({ msSinceSetup: 42_000 });
      obs.recordFunnelFirstReply({ legacy: true });

      expect(events[0]).toMatchObject({
        category: 'funnel.first_reply',
        details: { msSinceSetup: 42_000 },
      });
      expect(events[1]?.details).toEqual({ legacy: true });
    });

    it('recordFunnelChannelFirstReply emits platform + msSinceSetup', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordFunnelChannelFirstReply({ platform: 'telegram', msSinceSetup: 9_000 });

      expect(events[0]).toMatchObject({
        category: 'funnel.channel_first_reply',
        details: { platform: 'telegram', msSinceSetup: 9_000 },
      });
    });
  });

  describe('escape hatch', () => {
    it('recordEthosEvent passes through to writer', () => {
      const { writer, events } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.recordEthosEvent({
        category: 'audit.block',
        severity: 'warn',
        code: 'manual',
      });
      expect(events[0]).toMatchObject({ category: 'audit.block' });
    });

    // Compile-time assertion: an invalid category fails typecheck.
    // (Verified by `pnpm typecheck`; runtime is just a passthrough.)
  });

  describe('passthrough', () => {
    it('endTrace, endSpan, flush delegate to writer', () => {
      const { writer, tracesEnded, spansEnded, flushed } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.endTrace('t1', 'ok');
      obs.endSpan('s1', 'ok');
      obs.flush();
      expect(tracesEnded).toEqual([{ traceId: 't1', status: 'ok' }]);
      expect(spansEnded).toEqual([{ spanId: 's1', status: 'ok' }]);
      expect(flushed()).toBe(1);
    });

    it('startSpan translates obsConfig at the boundary', () => {
      const { writer, spans } = makeFakeWriter();
      const obs = new EthosObservability(writer);
      obs.startSpan({
        traceId: 't1',
        kind: 'tool_call',
        name: 'bash',
        attrs: { args: 'ls' },
        obsConfig: { storeToolArgs: 'none' },
      });
      expect(spans[0]?.redaction).toEqual({ level: 'none', extraPatterns: undefined });
    });
  });
});
