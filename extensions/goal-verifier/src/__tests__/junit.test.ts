import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  isTestFilePath,
  type JUnitSummary,
  judgeTestReport,
  lockedTestCoverage,
  parseJUnit,
} from '../junit';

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
      suite: 'src/users.test.ts',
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

  it('refuses input over the cap it is given, and says the cause is the limit', () => {
    const r = parseJUnit(`<testsuite>${' '.repeat(101)}</testsuite>`, 100);
    expect(r).toMatchObject({ limit: true });
  });

  it('parses a 4 MiB report under the default cap (the sandbox returns up to 8 MiB)', () => {
    const big = `<testsuite tests="1"><testcase name="a" classname="x"/><system-out>${'x'.repeat(4 * 1024 * 1024)}</system-out></testsuite>`;
    expect('error' in parseJUnit(big)).toBe(false);
  });

  it('refuses input over the 8 MiB default cap', () => {
    const r = parseJUnit(`<testsuite>${' '.repeat(8 * 1024 * 1024 + 1)}</testsuite>`);
    expect(r).toMatchObject({ limit: true });
  });

  it('does not expand unknown entities', () => {
    const s = parsed('<testsuite><testcase name="a&unknown;b" classname="c"/></testsuite>');
    expect(s.cases[0]?.name).toBe('a&unknown;b');
  });

  it('empty input yields zero tests; malformed markup is an error, not a throw', () => {
    expect('error' in parseJUnit('')).toBe(true);
    expect('error' in parseJUnit('  \n ')).toBe(true);
    expect('error' in parseJUnit('<!-- only a comment -->')).toBe(true);
    expect('error' in parseJUnit('<?xml version="1.0"?>')).toBe(true);
    expect('error' in parseJUnit('no markup at all')).toBe(true);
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

  function expectError(xml: string): void {
    expect('error' in parseJUnit(xml)).toBe(true);
  }

  /** Ways to smuggle `hide` (text that would close the container or add a case) past a naive scanner. */
  function escapes(c: string, hide: string): Array<[string, string]> {
    return [
      ['cdata', `<![CDATA[${hide}]]>`],
      ['comment', `<!-- ${hide} -->`],
      ['pi', `<?x ${hide} ?>`],
      ['double quote', `<q v="${hide}"/>`],
      ['single quote', `<q v='${hide}'/>`],
      ['raw <', `<q v="<${hide}"/>`],
      ['nested same-name', `<${c}></${c}>${hide}<${c}></${c}>`],
    ];
  }

  describe('forgery matrix', () => {
    const cases: Array<[string, string, string]> = [];
    for (const c of ['system-out', 'system-err', 'properties']) {
      for (const [label, payload] of escapes(c, `</${c}></testcase>`)) {
        cases.push([
          `${c} / ${label}`,
          `<testsuite><testcase name="m"><${c}>${payload}</${c}><failure/></testcase></testsuite>`,
          'm',
        ]);
      }
      cases.push([
        `${c} / nested testcase`,
        `<testsuite><testcase name="m"><${c}><testcase name="forged"/></${c}><failure/></testcase></testsuite>`,
        'forged',
      ]);
    }
    for (const c of ['properties', 'system-out', 'system-err']) {
      for (const [label, payload] of escapes(c, `</${c}><testcase name="forged"/>`)) {
        cases.push([
          `suite-level ${c} / ${label}`,
          `<testsuite><${c}>${payload}</${c}></testsuite>`,
          'forged',
        ]);
      }
    }
    cases.push([
      'suite-level properties / nested testcase',
      '<testsuite><properties><testcase name="forged"/></properties></testsuite>',
      'forged',
    ]);
    for (const [label, xml, name] of [...cases]) {
      cases.push([
        `testsuites / ${label}`,
        xml
          .replace('<testsuite>', '<testsuites><testsuite>')
          .replace('</testsuite>', '</testsuite></testsuites>'),
        name,
      ]);
    }
    it.each(cases)('%s never forges a pass', (_label, xml, name) => {
      expectNoForgedPass(xml, name);
    });
  });

  it('regression A: nested same-name skipped element does not close early', () => {
    const xml =
      '<testsuite><testcase name="real"><system-out><system-out></system-out><testcase name="forged"/></system-out><failure/></testcase></testsuite>';
    expectNoForgedPass(xml, 'real');
    expectNoForgedPass(xml, 'forged');
    expect(parsed(xml).cases).toEqual([{ name: 'real', classname: '', status: 'fail' }]);
  });

  it('regression B: a nested testcase cannot reset the outer one', () => {
    expectError(
      '<testsuite><testcase name="m"><testcase name="x"/><failure/></testcase></testsuite>',
    );
  });

  it('regression: quoted </properties> inside a child attribute', () => {
    expectNoForgedPass(
      '<testsuite><testcase name="m"><properties><property value="</properties></testcase>"/></properties><failure/></testcase></testsuite>',
      'm',
    );
  });

  describe('well-formedness', () => {
    it('mismatched close is an error', () => {
      expectError('<testsuite><testcase name="a"></testsuite></testcase>');
    });
    it('</system-output> does not close system-out', () => {
      expectError('<testsuite><system-out>a</system-output></system-out></testsuite>');
    });
    it('unclosed element at EOF is an error', () => {
      expectError('<testsuite><testcase name="a"/>');
    });
    it('two roots are an error', () => {
      expectError('<testsuite/><testsuite/>');
    });
    it('</name/> is an error', () => {
      expectError('<testsuite><testcase name="a"></testcase/></testsuite>');
    });
    it('closing tag with junk before > is an error', () => {
      expectError('<testsuite><system-out>a</system-out junk></testsuite>');
    });
    it('text outside the root is an error', () => {
      expectError('<testsuite/>trailing');
      expectError('<![CDATA[x]]><testsuite/>');
    });
    it('raw < in an attribute value is an error', () => {
      expectError('<testcase name="a<b"/>');
    });
    it('namespaced <j:failure/> counts as a failure', () => {
      const s = parsed('<testsuite><testcase name="a"><j:failure/></testcase></testsuite>');
      expect(s.cases[0]?.status).toBe('fail');
    });
    it('a failure that is not a direct child of the testcase does not count', () => {
      const s = parsed(
        '<testsuite><testcase name="a"><wrap><failure/></wrap></testcase></testsuite>',
      );
      expect(s.cases[0]?.status).toBe('pass');
    });
  });

  describe('element names', () => {
    const natural: Array<[string, (n: string) => string]> = [
      ['testsuites', (n) => `<${n}><testsuite/></${n}>`],
      ['testsuite', (n) => `<testsuite><${n}/></testsuite>`],
      [
        'testcase',
        (n) => `<testsuite><${n} name="b"><failure/></${n}><testcase name="c"/></testsuite>`,
      ],
      ['failure', (n) => `<testsuite><testcase name="m"><${n}/></testcase></testsuite>`],
      ['error', (n) => `<testsuite><testcase name="m"><${n}/></testcase></testsuite>`],
      ['skipped', (n) => `<testsuite><testcase name="m"><${n}/></testcase></testsuite>`],
      ['system-out', (n) => `<testsuite><${n}>x</${n}></testsuite>`],
      ['system-err', (n) => `<testsuite><${n}>x</${n}></testsuite>`],
      ['properties', (n) => `<testsuite><${n}/></testsuite>`],
    ];
    const variants = (n: string) => [
      n.charAt(0).toUpperCase() + n.slice(1),
      n.toUpperCase(),
      n
        .split('')
        .map((ch, i) => (i % 2 ? ch : ch.toUpperCase()))
        .join(''),
    ];
    const rows: Array<[string, string]> = [];
    for (const [n, build] of natural) {
      for (const v of variants(n)) rows.push([v, build(v)]);
    }
    it.each(rows)('case variant %s is an error', (_v, xml) => {
      expectError(xml);
    });

    it.each([
      ['<testsuite><testcase name="m"><failure:/></testcase></testsuite>'],
      ['<testsuite><1/></testsuite>'],
      ['<testsuite><:failure/></testsuite>'],
      ['<testsuite><a:b:c/></testsuite>'],
      ['<testsuite><-x/></testsuite>'],
    ])('ill-formed name is an error: %s', (xml) => {
      expectError(xml);
    });

    it('a prefixed local name in the wrong case is an error; correct case is fine', () => {
      expectError('<testsuite><testcase name="m"><j:Failure/></testcase></testsuite>');
      expect(parsed('<j:testsuite><j:testcase name="m"/></j:testsuite>').passed).toBe(1);
    });

    it('root must be testsuite or testsuites', () => {
      expectError('<testcase name="x"/>');
      expectError('<foo><testcase name="x"/></foo>');
      expect(parsed('<testsuites/>').tests).toBe(0);
    });
  });

  describe('real-world shapes', () => {
    it('BOM and xml declaration', () => {
      expect(parsed(`﻿${fixture('go.xml')}`).tests).toBe(3);
    });
    it('jest-junit', () => {
      const s = parsed(
        '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="jest tests" tests="2" failures="1" errors="0" time="1.2">\n  <testsuite name="a" errors="0" failures="1" skipped="0" timestamp="2026-12-04T10:00:00" time="0.9" tests="2">\n    <testcase classname="a works" name="a works" time="0.001">\n    </testcase>\n    <testcase classname="a fails" name="a fails" time="0.002">\n      <failure>Error: expected 1\n    at Object.&lt;anonymous&gt; (a.test.js:3:3)</failure>\n    </testcase>\n  </testsuite>\n</testsuites>',
      );
      expect(s).toMatchObject({ tests: 2, passed: 1, failed: 1 });
    });
    it('pytest with system-out and properties', () => {
      expect(parsed(fixture('pytest.xml')).tests).toBe(3);
    });
  });

  it('deep nesting and large floods stay linear', () => {
    const floods = [
      '<a>'.repeat(300000),
      `<testsuite><system-out>${'<x>'.repeat(300000)}`,
      `<testsuite><system-out>${'<x a="1" b="2"/>'.repeat(60000)}</system-out></testsuite>`,
      `<testsuite>${'<testcase name="t"/>'.repeat(50000)}</testsuite>`,
    ];
    for (const xml of floods) {
      const t0 = performance.now();
      parseJUnit(xml);
      expect(performance.now() - t0).toBeLessThan(1000);
    }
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

  it('minPassed 0 cannot pass an empty report', () => {
    const r = judgeTestReport(check({ minPassed: 0 }), parsed('<testsuite/>'), 0);
    expect(r.pass).toBe(false);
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

describe('locked test attribution', () => {
  it('a file attribute (testcase or suite) attributes cases; a locked file with none is unseen', () => {
    const s = parsed(
      '<testsuites><testsuite name="a" file="/work/tests/a.test.ts"><testcase name="x" classname="A"/></testsuite></testsuites>',
    );
    expect(s.cases[0]?.file).toBe('/work/tests/a.test.ts');
    expect(lockedTestCoverage(['tests/a.test.ts', 'tests/b.test.ts'], s.cases)).toEqual({
      attributed: true,
      unseen: ['tests/b.test.ts'],
    });
  });
  it('a pytest classname matches the dotted module, the vitest suite the path', () => {
    expect(lockedTestCoverage(['tests/test_api.py'], parsed(fixture('pytest.xml')).cases)).toEqual({
      attributed: true,
      unseen: [],
    });
    expect(
      lockedTestCoverage(
        ['src/users.test.ts', 'src/other.test.ts'],
        parsed(fixture('vitest.xml')).cases,
      ),
    ).toEqual({ attributed: true, unseen: ['src/other.test.ts'] });
  });
  it('nothing attributable is unknown, never unseen', () => {
    const s = parsed('<testsuite tests="1"><testcase name="a" classname="x"/></testsuite>');
    expect(lockedTestCoverage(['tests/a.test.ts'], s.cases)).toEqual({
      attributed: false,
      unseen: [],
    });
  });
  it('isTestFilePath knows test files from config and source', () => {
    for (const p of [
      'a.test.ts',
      'src/x.spec.tsx',
      'tests/test_a.py',
      'pkg/a_test.go',
      'src/__tests__/a.ts',
    ]) {
      expect(isTestFilePath(p), p).toBe(true);
    }
    for (const p of ['vitest.config.ts', 'src/a.ts', 'conftest.py', 'README.md']) {
      expect(isTestFilePath(p), p).toBe(false);
    }
  });
});
