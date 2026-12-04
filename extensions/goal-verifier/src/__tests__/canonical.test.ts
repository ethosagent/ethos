import { describe, expect, it } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';

// Same literal and hex as the mirror test in
// extensions/goal-store/src/__tests__/verification-store.test.ts. The hex is what
// SQLiteGoalStore.create() stores as draftSha256 (stableStringify in
// extensions/goal-store/src/index.ts). If either side changes, both tests fail.
const GOLDEN_SPEC: unknown = {
  version: 1,
  threshold: 0.8,
  rubric: [{ id: 'r1', description: 'café é 中', weight: 1.5, evidence: ['diff', 'files:a/b'] }],
  checks: [
    {
      id: 'c1',
      kind: 'http',
      description: 'x',
      method: 'GET',
      url: 'https://e.com',
      expectStatus: [200, 201],
      timeoutSec: 30,
      requiredNested: [[1, [2, 'é']], []],
      skipped: undefined,
    },
  ],
};
const GOLDEN_HEX = '044bb25f62fd19dc5a084b0897ceaa5476118a4cb07841ba5157e8174eda2e36';

describe('canonicalJson', () => {
  it('key order does not change the hash', () => {
    const a = { b: 1, a: { y: [1, 2], x: 'z' } };
    const b = { a: { x: 'z', y: [1, 2] }, b: 1 };
    expect(canonicalJson(a)).toBe('{"a":{"x":"z","y":[1,2]},"b":1}');
    expect(sha256Hex(canonicalJson(a))).toBe(sha256Hex(canonicalJson(b)));
  });

  it('NFC vs NFD strings hash equal, in values and keys', () => {
    const nfc = { café: 'café' };
    const nfd = { café: 'café' };
    expect(canonicalJson(nfd)).toBe(canonicalJson(nfc));
    expect(sha256Hex(canonicalJson(nfd))).toBe(sha256Hex(canonicalJson(nfc)));
  });

  it('sorts keys by UTF-16 code unit', () => {
    expect(canonicalJson({ b: 1, B: 2, é: 3, a: 4 })).toBe('{"B":2,"a":4,"b":1,"é":3}');
  });

  it('drops undefined object keys and uses shortest number form', () => {
    expect(canonicalJson({ a: undefined, b: 1.5, c: 1e21, d: -0, e: 0.1 })).toBe(
      '{"b":1.5,"c":1e+21,"d":0,"e":0.1}',
    );
  });

  it('serialises null, booleans and nested arrays', () => {
    expect(canonicalJson({ n: null, t: true, f: false, a: [[1, [2]], []] })).toBe(
      '{"a":[[1,[2]],[]],"f":false,"n":null,"t":true}',
    );
  });

  it('throws on undefined array elements', () => {
    expect(() => canonicalJson([1, undefined])).toThrow(/undefined array element/);
  });

  it('throws on array holes (sparse arrays)', () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the point of this test
    expect(() => canonicalJson([1, , 3])).toThrow(/undefined array element/);
  });

  it('throws on NaN, Infinity, BigInt, functions, symbols, undefined root', () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(/non-finite/);
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(/non-finite/);
    expect(() => canonicalJson(Number.NEGATIVE_INFINITY)).toThrow(/non-finite/);
    expect(() => canonicalJson({ a: 10n })).toThrow(/unsupported bigint/);
    expect(() => canonicalJson({ a: () => 1 })).toThrow(/unsupported function/);
    expect(() => canonicalJson({ a: Symbol('s') })).toThrow(/unsupported symbol/);
    expect(() => canonicalJson(undefined)).toThrow(/unsupported undefined/);
  });

  it('throws on cyclic structures but allows shared (non-cyclic) references', () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(() => canonicalJson(o)).toThrow(/cyclic/);
    const arr: unknown[] = [];
    arr.push(arr);
    expect(() => canonicalJson(arr)).toThrow(/cyclic/);
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });

  it('matches goal-store stableStringify (golden hash)', () => {
    expect(sha256Hex(canonicalJson(GOLDEN_SPEC))).toBe(GOLDEN_HEX);
  });
});

describe('sha256Hex', () => {
  it('is lowercase hex sha-256 of the UTF-8 bytes', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
