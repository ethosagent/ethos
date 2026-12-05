import { describe, expect, it } from 'vitest';
import {
  ETHOS_EVENT_CATEGORIES,
  ETHOS_TRACE_KINDS,
  EthosObservability,
} from '../observability/ethos-observability';
import { makeFakeWriter } from './ethos-observability-fixtures';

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
