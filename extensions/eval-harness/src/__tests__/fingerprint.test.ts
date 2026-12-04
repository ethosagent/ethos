import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  type EvalFingerprint,
  fingerprintKey,
  suiteFingerprintKey,
  taskSetHash,
} from '../fingerprint';

function fingerprint(overrides: Partial<EvalFingerprint> = {}): EvalFingerprint {
  return {
    ethosVersion: '1.0.1',
    provider: 'anthropic',
    model: 'claude-sonnet',
    personalityId: 'engineer',
    personalityHash: 'p-hash',
    toolsetHash: 't-hash',
    suiteVersion: '1',
    taskSetHash: 'ts-hash',
    images: { 'ghcr.io/x/y@sha256:aa': 'sha256:aa' },
    temperature: null,
    seedPolicy: 'policy',
    ...overrides,
  };
}

describe('canonicalJson (D13)', () => {
  it('is independent of key insertion order, at every depth', () => {
    const a = { b: 1, a: { y: [1, { q: 2, p: 1 }], x: 'x' } };
    const b = { a: { x: 'x', y: [1, { p: 1, q: 2 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"x":"x","y":[1,{"p":1,"q":2}]},"b":1}');
  });

  it('drops undefined members so an absent optional equals an omitted one', () => {
    expect(canonicalJson({ a: 1, gitSha: undefined })).toBe(canonicalJson({ a: 1 }));
  });

  it('keeps array order (arrays are ordered data)', () => {
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });
});

describe('fingerprintKey (D13)', () => {
  it('is sha256 of the canonical JSON', () => {
    const fp = fingerprint();
    expect(fingerprintKey(fp)).toBe(createHash('sha256').update(canonicalJson(fp)).digest('hex'));
  });

  it('is stable across key order', () => {
    const fp = fingerprint();
    const reordered = Object.fromEntries(Object.entries(fp).reverse());
    expect(fingerprintKey(reordered)).toBe(fingerprintKey(fp));
  });

  const changes: Array<[string, Partial<EvalFingerprint>]> = [
    ['ethosVersion', { ethosVersion: '1.0.2' }],
    ['gitSha', { gitSha: 'abc123' }],
    ['provider', { provider: 'openai' }],
    ['model', { model: 'claude-haiku' }],
    ['tierOverride', { tierOverride: 'deep' }],
    ['personalityId', { personalityId: 'reviewer' }],
    ['personalityHash', { personalityHash: 'p2' }],
    ['toolsetHash', { toolsetHash: 't2' }],
    ['suiteVersion', { suiteVersion: '2' }],
    ['taskSetHash', { taskSetHash: 'ts2' }],
    ['images', { images: { 'ghcr.io/x/y@sha256:bb': 'sha256:bb' } }],
    ['temperature', { temperature: 0 }],
    ['seedPolicy', { seedPolicy: 'other' }],
  ];
  it.each(changes)('changes when %s changes', (_field, override) => {
    expect(fingerprintKey(fingerprint(override))).not.toBe(fingerprintKey(fingerprint()));
  });
});

describe('taskSetHash', () => {
  const t = (id: string, taskYaml: string) => ({ manifest: { id }, taskYaml });

  it('ignores task order', () => {
    expect(taskSetHash([t('a/b/c', 'x'), t('a/b/d', 'y')])).toBe(
      taskSetHash([t('a/b/d', 'y'), t('a/b/c', 'x')]),
    );
  });

  it('changes when a task is added or its yaml changes', () => {
    const base = taskSetHash([t('a/b/c', 'x')]);
    expect(taskSetHash([t('a/b/c', 'x'), t('a/b/d', 'y')])).not.toBe(base);
    expect(taskSetHash([t('a/b/c', 'x2')])).not.toBe(base);
  });
});

describe('suiteFingerprintKey (R11)', () => {
  it('keys one suite of a run fingerprint, untouched by another suite', () => {
    const a = fingerprint();
    const run1 = { suites: { a, b: fingerprint({ personalityId: 'reviewer' }) } };
    const run2 = {
      suites: { a, b: fingerprint({ personalityId: 'reviewer', suiteVersion: '9' }) },
    };
    expect(suiteFingerprintKey(run1, 'a')).toBe(fingerprintKey(a));
    expect(suiteFingerprintKey(run2, 'a')).toBe(suiteFingerprintKey(run1, 'a'));
    expect(suiteFingerprintKey(run2, 'b')).not.toBe(suiteFingerprintKey(run1, 'b'));
    expect(suiteFingerprintKey(run1, 'missing')).toBeNull();
  });
});
