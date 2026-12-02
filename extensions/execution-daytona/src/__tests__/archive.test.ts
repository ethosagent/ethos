// Daytona `autoArchiveInterval` follows `spec.archiveAfterMs` (plan closeout T9). The unit is
// minutes: v0 Daytona.d.ts:138 "Auto-archive interval in minutes (0 means the maximum interval
// will be used). Default is 7 days", field at :164.
import type { SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createOptsFor } from '../map';

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'my-snap',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1' },
  backstopIdleMs: 600_000,
  ...over,
});
const optsOf = (over: Partial<SandboxSpec> = {}, memory = false) =>
  createOptsFor(spec(over), { memory }).opts;

describe('autoArchiveInterval from archiveAfterMs', () => {
  it('one day is 1440 minutes', () => {
    expect(optsOf({ archiveAfterMs: 86_400_000 }).autoArchiveInterval).toBe(1440);
  });

  it('rounds a partial minute up', () => {
    expect(optsOf({ archiveAfterMs: 60_001 }).autoArchiveInterval).toBe(2);
  });

  it('is at least 1: 0 would mean "the maximum" to Daytona', () => {
    expect(optsOf({ archiveAfterMs: 1 }).autoArchiveInterval).toBe(1);
    expect(optsOf({ archiveAfterMs: 0 }).autoArchiveInterval).toBe(1);
  });

  it('clamps 90 days to the 30-day maximum, 43200 minutes', () => {
    expect(optsOf({ archiveAfterMs: 90 * 86_400_000 }).autoArchiveInterval).toBe(43_200);
  });

  it('is absent when the spec has none, so Daytona keeps its default', () => {
    expect('autoArchiveInterval' in optsOf()).toBe(false);
  });

  it('autoDeleteInterval stays -1, with or without it, in both lifecycle modes', () => {
    expect(optsOf().autoDeleteInterval).toBe(-1);
    expect(optsOf({ archiveAfterMs: 86_400_000 }).autoDeleteInterval).toBe(-1);
    expect(optsOf({ archiveAfterMs: 86_400_000 }, true).autoDeleteInterval).toBe(-1);
  });
});
