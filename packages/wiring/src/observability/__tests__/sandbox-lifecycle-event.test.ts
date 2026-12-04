// Plan 08 Task 0.13 — the `sandbox.lifecycle` event carries no clear workspace
// key and no env value.
import { workspaceHash } from '@ethosagent/execution-sandbox';
import { detectSecrets } from '@ethosagent/safety-redact';
import type { ObservabilityWriter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { EthosObservability } from '../ethos-observability';
import { sandboxLifecyclePayload } from '../sandbox-lifecycle-event';

describe('sandbox.lifecycle observability', () => {
  it('hashes the workspace key and records only metadata', () => {
    const events: unknown[] = [];
    const writer = {
      recordEvent: (e: unknown) => events.push(e),
    } as unknown as ObservabilityWriter;
    const obs = new EthosObservability(writer);
    const key = 'goal:0f3c2a9e-1111-4222-8333-444455556666';
    obs.recordSandboxLifecycle({
      workspaceKey: key,
      kind: 'lost',
      ok: false,
      provider: 'fake',
      reason: 'gone',
    });
    expect(events).toHaveLength(1);
    const body = JSON.stringify(events[0]);
    expect(body).toContain('"category":"sandbox.lifecycle"');
    expect(body).toContain('"severity":"warn"');
    expect(body).not.toContain(key);
    expect(body).not.toContain('0f3c2a9e');
    expect(body).toContain('"workload":"goals"');
    expect(detectSecrets(body)).toEqual([]);
  });

  it('the payload has exactly the metadata fields, whatever extra the caller passes', () => {
    const p = sandboxLifecyclePayload({
      workspaceKey: 'session:cli:1',
      kind: 'hibernate',
      ok: true,
      reason: 'idle',
      durationMs: 12,
      ...({ env: { GITHUB_TOKEN: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } as object),
    });
    expect(Object.keys(p).sort()).toEqual([
      'durationMs',
      'kind',
      'ok',
      'reason',
      'workload',
      'workspace',
    ]);
    expect(detectSecrets(JSON.stringify(p))).toEqual([]);
    // The box tag `ethos.workspace` carries the same hash, so a box and its events correlate.
    expect(p.workspace).toBe(workspaceHash('session:cli:1'));
  });
});
