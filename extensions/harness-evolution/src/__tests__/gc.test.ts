import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { planBlobGc } from '../gc';
import { SQLiteEvolutionArchive } from '../store';
import type { VariantRow } from '../types';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ethos-gc-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const h = (c: string): string => c.repeat(64);

describe('planBlobGc', () => {
  it('keeps referenced blobs and removes only the unreferenced ones', () => {
    const plan = planBlobGc(new Set([h('a'), h('b')]), [h('c'), h('a'), h('d'), h('a')]);
    expect(plan.keep).toEqual([h('a')]);
    expect(plan.remove).toEqual([h('c'), h('d')]);
  });

  it('removes nothing when everything present is referenced, and ignores references that are absent', () => {
    expect(planBlobGc(new Set([h('a'), h('z')]), [h('a')])).toEqual({ keep: [h('a')], remove: [] });
  });
});

describe('SQLiteEvolutionArchive.blobRefs', () => {
  const row = (
    id: string,
    pid: string,
    files: VariantRow['manifest'],
    status: VariantRow['status'],
  ) =>
    ({
      id,
      personalityId: pid,
      parentId: null,
      epoch: 0,
      origin: 'live',
      manifest: files,
      op: null,
      status,
      statusReason: null,
      toolBucket: null,
      promptBucket: null,
      staticPromptBytes: null,
      runId: null,
      generation: null,
      promotionState: 'none',
      candidateId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    }) satisfies VariantRow;

  it('names every hash of every variant (all personalities and statuses) and skips null entries', () => {
    const a = new SQLiteEvolutionArchive(join(dir, 'a.db'));
    a.insertVariant(
      row('v1', 'coder', { 'SOUL.md': h('1'), 'toolset.yaml': null, 'config.yaml': null }, 'root'),
    );
    a.insertVariant(
      row(
        'v2',
        'coder',
        { 'SOUL.md': h('2'), 'toolset.yaml': null, 'config.yaml': null },
        'rejected',
      ),
    );
    a.insertVariant(
      row(
        'v3',
        'writer',
        { 'SOUL.md': h('1'), 'toolset.yaml': null, 'config.yaml': h('3') },
        'invalid',
      ),
    );
    const refs = a.blobRefs();
    expect([...refs.hashes].sort()).toEqual([h('1'), h('2'), h('3')]);
    expect(refs.personalities.sort()).toEqual(['coder', 'writer']);
    a.close();
  });
});
