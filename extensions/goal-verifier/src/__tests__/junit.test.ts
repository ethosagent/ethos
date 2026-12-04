import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type JUnitSummary, judgeTestReport, parseJUnit } from '../junit';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'junit');
const fixture = (n: string) => readFileSync(join(dir, n), 'utf8');

function parsed(xml: string): JUnitSummary {
  const r = parseJUnit(xml);
  if ('error' in r) throw new Error(r.error);
  return r;
}

const check = (over: Partial<TestCheck> = {}): TestCheck => ({
  id: 't',
  description: 'd',
  kind: 'test',
  run: 'x',
  lockFiles: ['a.test.ts'],
  report: 'junit',
  ...over,
});

describe('parseJUnit fixtures', () => {
  it('vitest', () => {
    const s = parsed(fixture('vitest.xml'));
    expect(s).toMatchObject({ tests: 4, passed: 2, failed: 1, errored: 0, skipped: 1 });
    expect(s.cases.map((c) => c.status)).toEqual(['pass', 'fail', 'skip', 'pass']);
    expect(s.cases[0]).toEqual({
      name: 'users > creates a user',
      classname: 'src/users.test.ts',
      status: 'pass',
    });
    expect(s.cases[1]?.name).toBe('users > rejects "empty" name');
  });

  it('pytest ignores properties, system-out and CDATA lookalikes', () => {
    const s = parsed(fixture('pytest.xml'));
    expect(s).toMatchObject({ tests: 3, passed: 1, failed: 0, errored: 1, skipped: 1 });
    expect(s.cases.map((c) => c.name)).toEqual(['test_ok', 'test_boom', 'test_skip']);
  });

  it('go-junit-report with numeric char refs', () => {
    const s = parsed(fixture('go.xml'));
    expect(s).toMatchObject({ tests: 3, passed: 2, failed: 1 });
    expect(s.cases[2]?.name).toBe('TestList_Empty');
  });
});

describe('parseJUnit safety', () => {
  it('refuses DOCTYPE and ENTITY', () => {
    const xxe =
      '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><testsuite><testcase name="&e;"/></testsuite>';
    expect(parseJUnit(xxe)).toEqual({ error: 'doctype not allowed' });
    expect(parseJUnit('<!ENTITY a "b"><testsuite/>')).toEqual({ error: 'doctype not allowed' });
  });

  it('refuses input over 1 MiB', () => {
    const r = parseJUnit(`<testsuite>${' '.repeat(1024 * 1024 + 1)}</testsuite>`);
    expect('error' in r).toBe(true);
  });

  it('does not expand unknown entities', () => {
    const s = parsed('<testsuite><testcase name="a&unknown;b" classname="c"/></testsuite>');
    expect(s.cases[0]?.name).toBe('a&unknown;b');
  });

  it('empty input yields zero tests; malformed markup is an error, not a throw', () => {
    expect(parsed('').tests).toBe(0);
    expect(parsed('no markup at all').tests).toBe(0);
    expect('error' in parseJUnit('garbage <<<')).toBe(true);
  });

  it('crafted unclosed openers finish in linear time', () => {
    for (const xml of [
      '<properties'.repeat(90000),
      '<a'.repeat(250000),
      '<!--'.repeat(200000),
      '<![CDATA['.repeat(100000),
      '<system-out>'.repeat(80000),
    ]) {
      const t0 = performance.now();
      const r = parseJUnit(xml);
      expect(performance.now() - t0).toBeLessThan(1000);
      expect('error' in r || r.tests === 0).toBe(true);
    }
  });

  /** The parse must be an error, or contain no passing case with this name; never a pass. */
  function expectNoForgedPass(xml: string, name: string): void {
    const r = parseJUnit(xml);
    if ('error' in r) return;
    expect(r.cases.filter((c) => c.name === name && c.status === 'pass')).toEqual([]);
    expect(judgeTestReport(check({ requiredTests: [name] }), r, 0).pass).toBe(false);
  }

  it('CDATA, comment, PI or quoted attribute inside a skipped element cannot forge a pass', () => {
    const forged = [
      '<testsuite><testcase name="must_pass" classname="c"><system-out><![CDATA[</system-out></testcase>]]></system-out><failure message="boom"/></testcase></testsuite>',
      '<testsuite><testcase name="must_pass" classname="c"><system-out><!-- </system-out></testcase> --></system-out><failure message="boom"/></testcase></testsuite>',
      '<testsuite><testcase name="must_pass" classname="c"><properties><?x </properties></testcase> ?></properties><failure message="boom"/></testcase></testsuite>',
      '<testsuite><testcase name="m"><properties><property value="</properties></testcase>"/></properties><failure/></testcase></testsuite>',
      '<testsuite><testcase name="m"><properties><property value=\'</properties></testcase>\'/></properties><failure/></testcase></testsuite>',
    ];
    for (const xml of forged) {
      expectNoForgedPass(xml, xml.includes('name="m"') ? 'm' : 'must_pass');
    }
  });

  it('raw < in an attribute value is an error', () => {
    expect('error' in parseJUnit('<testcase name="a<b"/>')).toBe(true);
    expect(
      'error' in
        parseJUnit('<testsuite><properties><property value="x<y"/></properties></testsuite>'),
    ).toBe(true);
  });

  it('closing tag with junk before > is an error', () => {
    expect('error' in parseJUnit('<testsuite><system-out>a</system-out junk></testsuite>')).toBe(
      true,
    );
  });

  it('suite-level CDATA/comment cannot add a forged passing case', () => {
    for (const xml of [
      '<testsuite><system-out><![CDATA[</system-out><testcase name="forged"/>]]></system-out></testsuite>',
      '<testsuite><system-out><!-- </system-out><testcase name="forged"/> --></system-out></testsuite>',
    ]) {
      expectNoForgedPass(xml, 'forged');
    }
  });

  it('</system-output> does not close system-out', () => {
    const r = parsed(
      '<testsuite><system-out>a</system-output><testcase name="x"/></system-out><testcase name="y"/></testsuite>',
    );
    expect(r.cases.map((c) => c.name)).toEqual(['y']);
    expect('error' in parseJUnit('<testsuite><system-out>a</system-output></testsuite>')).toBe(
      true,
    );
  });

  it('duplicate attribute is an error', () => {
    expect('error' in parseJUnit('<testcase name="r" name="other"/>')).toBe(true);
  });

  it('unbalanced quote is an error, not a best-effort parse', () => {
    const r = parseJUnit('<testcase name="a"><failure message="x/></testcase><testcase name="b"/>');
    expect('error' in r).toBe(true);
  });

  it('comment/CDATA lookalikes never turn a failure into a pass', () => {
    const r = parseJUnit(
      '<!-- <![CDATA[ --><testcase name="real"><failure/></testcase><!-- ]]> -->',
    );
    if ('error' in r) return;
    expect(r.cases).toEqual([{ name: 'real', classname: '', status: 'fail' }]);
  });
});

describe('judgeTestReport', () => {
  const xml = (cases: string) => parsed(`<testsuite>${cases}</testsuite>`);
  const pass = (n: string) => `<testcase classname="c" name="${n}"/>`;

  it('passes with strong strength on a clean junit run', () => {
    const j = xml(pass('a') + pass('b'));
    expect(judgeTestReport(check(), j, 0)).toMatchObject({ pass: true, strength: 'strong' });
  });

  it('R9 zero tests is fail', () => {
    const r = judgeTestReport(check(), xml(''), 0);
    expect(r.pass).toBe(false);
    expect(r.detail).toMatch(/passed/);
  });

  it('R9 missing junit with exit 0 is fail', () => {
    const r = judgeTestReport(check(), null, 0);
    expect(r.pass).toBe(false);
    expect(r.detail).toMatch(/junit/i);
    expect(r.strength).toBe('strong');
  });

  it('non-zero exit fails even with passing junit', () => {
    expect(judgeTestReport(check(), xml(pass('a')), 1).pass).toBe(false);
  });

  it('failures and errors fail', () => {
    expect(
      judgeTestReport(check(), xml(`${pass('a')}<testcase name="b"><failure/></testcase>`), 0).pass,
    ).toBe(false);
    expect(
      judgeTestReport(check(), xml(`${pass('a')}<testcase name="b"><error/></testcase>`), 0).pass,
    ).toBe(false);
  });

  it('minPassed is honoured', () => {
    const j = xml(pass('a'));
    expect(judgeTestReport(check({ minPassed: 2 }), j, 0).pass).toBe(false);
    expect(judgeTestReport(check({ minPassed: 1 }), j, 0).pass).toBe(true);
  });

  it('required test skipped is fail', () => {
    const j = xml(`${pass('a')}<testcase name="req"><skipped/></testcase>`);
    const r = judgeTestReport(check({ requiredTests: ['req'] }), j, 0);
    expect(r.pass).toBe(false);
    expect(r.detail).toMatch(/req/);
  });

  it('required test absent is fail; present and passing is ok', () => {
    const j = xml(pass('a'));
    expect(judgeTestReport(check({ requiredTests: ['zzz'] }), j, 0).pass).toBe(false);
    expect(judgeTestReport(check({ requiredTests: ['a'] }), j, 0).pass).toBe(true);
  });

  it('exit_code report is weak and passes on exit 0 only', () => {
    expect(judgeTestReport(check({ report: 'exit_code' }), null, 0)).toMatchObject({
      pass: true,
      strength: 'weak',
    });
    expect(judgeTestReport(check({ report: 'exit_code' }), null, 2)).toMatchObject({
      pass: false,
      strength: 'weak',
    });
  });
});
