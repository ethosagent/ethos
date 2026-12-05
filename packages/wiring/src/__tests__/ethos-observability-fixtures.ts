import type { ObsEvent, ObservabilityWriter, RedactionPolicy } from '@ethosagent/types';

export interface RecordedTrace {
  sessionId?: string;
  kind: string;
  subjectId?: string;
  snapshotId?: string;
  attrs?: Record<string, unknown>;
  redaction?: RedactionPolicy;
}

export interface RecordedSpan {
  traceId: string;
  parentSpanId?: string;
  kind: string;
  name: string;
  attrs?: Record<string, unknown>;
  redaction?: RedactionPolicy;
}

export function makeFakeWriter() {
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
