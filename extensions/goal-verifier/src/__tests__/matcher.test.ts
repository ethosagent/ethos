import type { Matcher } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { evaluateMatcher, jsonPathGet } from '../matcher';

const ok = (m: Matcher, text: string) => evaluateMatcher(m, text).ok;

describe('evaluateMatcher', () => {
  it('equals honours trim', () => {
    expect(ok({ op: 'equals', value: 'a' }, ' a\n')).toBe(false);
    expect(ok({ op: 'equals', value: 'a', trim: true }, ' a\n')).toBe(true);
    expect(ok({ op: 'equals', value: 'a' }, 'a')).toBe(true);
  });

  it('contains / not_contains', () => {
    expect(ok({ op: 'contains', value: 'foo' }, 'a foo b')).toBe(true);
    expect(ok({ op: 'contains', value: 'foo' }, 'bar')).toBe(false);
    expect(ok({ op: 'not_contains', value: 'foo' }, 'bar')).toBe(true);
    expect(ok({ op: 'not_contains', value: 'foo' }, 'a foo')).toBe(false);
  });

  it('regex flags', () => {
    expect(ok({ op: 'regex', pattern: '^ab' }, 'AB')).toBe(false);
    expect(ok({ op: 'regex', pattern: '^ab', flags: 'i' }, 'AB')).toBe(true);
    expect(ok({ op: 'regex', pattern: '^b$' }, 'a\nb\nc')).toBe(false);
    expect(ok({ op: 'regex', pattern: '^b$', flags: 'm' }, 'a\nb\nc')).toBe(true);
    expect(ok({ op: 'regex', pattern: '^B$', flags: 'im' }, 'a\nb\nc')).toBe(true);
  });

  it('regex over 200 chars refused', () => {
    const r = evaluateMatcher({ op: 'regex', pattern: 'a'.repeat(201) }, 'a'.repeat(201));
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/200/);
  });

  it('regex that does not compile is refused, never throws', () => {
    const r = evaluateMatcher({ op: 'regex', pattern: '(' }, 'x');
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/compile/);
  });

  it('oversized output fails every op closed (padding cannot forge not_contains)', () => {
    const text = `${'x'.repeat(1024 * 1024)}ERROR`;
    const ms: Matcher[] = [
      { op: 'equals', value: 'x' },
      { op: 'contains', value: 'x' },
      { op: 'not_contains', value: 'ERROR' },
      { op: 'regex', pattern: 'x' },
      { op: 'json_equals', path: '$', value: 1 },
      { op: 'number', cmp: '>=', value: 0 },
    ];
    for (const m of ms) {
      const r = evaluateMatcher(m, text);
      expect(r.ok).toBe(false);
      expect(r.detail).toBe('output exceeds 1 MiB; cannot be evaluated');
    }
    expect(ok({ op: 'not_contains', value: 'ERROR' }, 'x'.repeat(1024 * 1024))).toBe(true);
  });

  it('truncated upstream stream fails every op closed', () => {
    const r = evaluateMatcher({ op: 'not_contains', value: 'ERROR' }, 'short', { truncated: true });
    expect(r).toEqual({ ok: false, detail: 'output exceeds 1 MiB; cannot be evaluated' });
    expect(evaluateMatcher({ op: 'contains', value: 'sh' }, 'short', { truncated: true }).ok).toBe(
      false,
    );
    expect(evaluateMatcher({ op: 'contains', value: 'sh' }, 'short', { truncated: false }).ok).toBe(
      true,
    );
  });

  it('json_equals reads $.data[0].id', () => {
    const text = JSON.stringify({ data: [{ id: 7 }, { id: 8 }] });
    expect(ok({ op: 'json_equals', path: '$.data[0].id', value: 7 }, text)).toBe(true);
    expect(ok({ op: 'json_equals', path: '$.data[1].id', value: 7 }, text)).toBe(false);
    expect(ok({ op: 'json_equals', path: '$.data[0].id', value: '7' }, text)).toBe(false);
    expect(ok({ op: 'json_equals', path: '$.n', value: null }, '{"n":null}')).toBe(true);
    expect(ok({ op: 'json_equals', path: '$', value: true }, 'true')).toBe(true);
  });

  it('json_equals: bad JSON and missing path are clear failures', () => {
    const bad = evaluateMatcher({ op: 'json_equals', path: '$.a', value: 1 }, 'not json');
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/JSON/);
    const miss = evaluateMatcher({ op: 'json_equals', path: '$.a.b', value: 1 }, '{"a":{}}');
    expect(miss.ok).toBe(false);
    expect(miss.detail).toMatch(/path/);
  });

  it('number cmp on whole trimmed text', () => {
    expect(ok({ op: 'number', cmp: '>=', value: 3 }, ' 3\n')).toBe(true);
    expect(ok({ op: 'number', cmp: '<', value: 3 }, '3')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 2.5 }, '2.5')).toBe(true);
    expect(ok({ op: 'number', cmp: '!=', value: 2 }, '3')).toBe(true);
    expect(ok({ op: 'number', cmp: '<=', value: 2 }, '2')).toBe(true);
    expect(ok({ op: 'number', cmp: '>', value: 2 }, '2')).toBe(false);
  });

  it('number cmp via json path', () => {
    expect(
      ok({ op: 'number', cmp: '>', value: 1, path: '$.stats.count' }, '{"stats":{"count":5}}'),
    ).toBe(true);
    expect(
      ok({ op: 'number', cmp: '>', value: 1, path: '$.stats.count' }, '{"stats":{"count":"5"}}'),
    ).toBe(true);
  });

  it('number: $rows counts non-empty CSV data rows after the header', () => {
    expect(ok({ op: 'number', cmp: '==', value: 2, path: '$rows' }, 'id\n1\n2\n')).toBe(true);
    expect(ok({ op: 'number', cmp: '==', value: 0, path: '$rows' }, 'id\n')).toBe(true);
    expect(ok({ op: 'number', cmp: '==', value: 0, path: '$rows' }, '')).toBe(true);
    expect(ok({ op: 'number', cmp: '==', value: 1, path: '$rows' }, 'id\r\n1\r\n\r\n')).toBe(true);
  });

  it('number accepts only finite decimal numbers', () => {
    expect(ok({ op: 'number', cmp: '>', value: 0 }, 'Infinity')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 16 }, '0x10')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 1 }, '0b1')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 1000 }, '1e3')).toBe(true);
    expect(ok({ op: 'number', cmp: '==', value: -1.5 }, ' -1.5 ')).toBe(true);
    expect(ok({ op: 'number', cmp: '==', value: 0.5 }, '.5')).toBe(true);
    expect(ok({ op: 'number', cmp: '>', value: 0, path: '$.a' }, '{"a":"Infinity"}')).toBe(false);
    expect(ok({ op: 'number', cmp: '>', value: 0, path: '$.a' }, '{"a":"0x10"}')).toBe(false);
    expect(ok({ op: 'number', cmp: '>', value: 0, path: '$.a' }, '{"a":1e999}')).toBe(false);
  });

  it('number: NaN, bad JSON and missing path fail clearly', () => {
    expect(evaluateMatcher({ op: 'number', cmp: '==', value: 1 }, 'abc').detail).toMatch(/number/);
    expect(ok({ op: 'number', cmp: '==', value: 1 }, '')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 1, path: '$.a' }, 'zzz')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 1, path: '$.a' }, '{}')).toBe(false);
    expect(ok({ op: 'number', cmp: '==', value: 1, path: '$.a' }, '{"a":"x"}')).toBe(false);
  });
});

describe('jsonPathGet', () => {
  const obj = { a: { b: [{ c: 1 }, { 'd e': 2 }] }, 'k.k': 3 };
  it('supports $, .key, [n], ["key"]', () => {
    expect(jsonPathGet(obj, '$')).toBe(obj);
    expect(jsonPathGet(obj, '$.a.b[0].c')).toBe(1);
    expect(jsonPathGet(obj, '$.a.b[1]["d e"]')).toBe(2);
    expect(jsonPathGet(obj, '$["k.k"]')).toBe(3);
  });
  it('anything else is undefined', () => {
    expect(jsonPathGet(obj, '$.a.*')).toBeUndefined();
    expect(jsonPathGet(obj, '$..c')).toBeUndefined();
    expect(jsonPathGet(obj, '$.a.b[?(@.c)]')).toBeUndefined();
    expect(jsonPathGet(obj, '$.a.b[0:1]')).toBeUndefined();
    expect(jsonPathGet(obj, 'a.b')).toBeUndefined();
    expect(jsonPathGet(obj, '$.a.b[9]')).toBeUndefined();
    expect(jsonPathGet(obj, '$.nope.x')).toBeUndefined();
    expect(jsonPathGet(obj, '$.a.constructor')).toBeUndefined();
    expect(jsonPathGet(obj, '$.__proto__')).toBeUndefined();
  });
});
