import type { TestCheck } from '@ethosagent/types';

const MAX_XML_BYTES = 1024 * 1024;

export interface JUnitSummary {
  tests: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  cases: Array<{ name: string; classname: string; status: 'pass' | 'fail' | 'error' | 'skip' }>;
}

type CaseStatus = JUnitSummary['cases'][number]['status'];

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Decode the five XML builtins and numeric char refs; anything else stays literal. */
function decode(s: string): string {
  return s.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(lt|gt|amp|quot|apos));/g,
    (whole, hex, dec, name) => {
      if (name) return NAMED[name as string] ?? whole;
      const cp = hex ? Number.parseInt(hex as string, 16) : Number.parseInt(dec as string, 10);
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
        return whole;
      return String.fromCodePoint(cp);
    },
  );
}

function attrs(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1] as string] = decode((m[2] ?? m[3]) as string);
  }
  return out;
}

const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

/**
 * Tiny JUnit tokenizer: testcase elements with failure/error/skipped children.
 * DTDs are refused outright and only the five XML builtin entities are decoded, so
 * external entity expansion (XXE) cannot occur. Comments, CDATA, system-out/err and
 * properties are dropped before tokenizing so their content can never forge a testcase.
 */
export function parseJUnit(xml: string): JUnitSummary | { error: string } {
  if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES)
    return { error: 'junit xml larger than 1 MiB' };
  if (/<!\s*(?:doctype|entity)/i.test(xml)) return { error: 'doctype not allowed' };

  const body = xml
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(system-out|system-err|properties)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1\s*>)/g, '');

  const cases: JUnitSummary['cases'] = [];
  let cur: { name: string; classname: string; status: CaseStatus } | null = null;

  for (const m of body.matchAll(TAG)) {
    const closing = m[1] === '/';
    const tag = m[2] as string;
    const raw = m[3] as string;
    const selfClosing = raw.trimEnd().endsWith('/');
    if (tag === 'testcase') {
      if (closing) {
        if (cur) cases.push(cur);
        cur = null;
        continue;
      }
      if (cur) cases.push(cur);
      const a = attrs(raw);
      cur = { name: a.name ?? '', classname: a.classname ?? '', status: 'pass' };
      if (selfClosing) {
        cases.push(cur);
        cur = null;
      }
    } else if (cur && !closing) {
      if (tag === 'failure') cur.status = 'fail';
      else if (tag === 'error') cur.status = 'error';
      else if (tag === 'skipped' && cur.status === 'pass') cur.status = 'skip';
    }
  }
  if (cur) cases.push(cur);

  const count = (s: CaseStatus) => cases.filter((c) => c.status === s).length;
  return {
    tests: cases.length,
    passed: count('pass'),
    failed: count('fail'),
    errored: count('error'),
    skipped: count('skip'),
    cases,
  };
}

/**
 * Decide a `test` check from its report. `report: 'junit'` is strong evidence and needs a parsed
 * report, at least `minPassed` (default 1) passes, no failures/errors and every `requiredTests`
 * name passing. `report: 'exit_code'` is weak by definition (decisions D1/R9).
 */
export function judgeTestReport(
  check: TestCheck,
  junit: JUnitSummary | null,
  exitCode: number,
): { pass: boolean; detail: string; strength: 'strong' | 'weak' } {
  if (check.report === 'exit_code') {
    return {
      pass: exitCode === 0,
      detail: exitCode === 0 ? 'exit code 0 (weak: no test report)' : `exit code ${exitCode}`,
      strength: 'weak',
    };
  }
  const strength = 'strong' as const;
  const fail = (detail: string) => ({ pass: false, detail, strength });
  if (exitCode !== 0) return fail(`exit code ${exitCode}`);
  if (!junit) return fail('junit report missing or unparseable (exit 0 alone is not evidence)');
  const min = check.minPassed ?? 1;
  if (junit.passed < min) return fail(`${junit.passed} passed, need at least ${min}`);
  if (junit.failed + junit.errored > 0) {
    return fail(`${junit.failed} failed and ${junit.errored} errored`);
  }
  for (const name of check.requiredTests ?? []) {
    const found = junit.cases.filter((c) => c.name === name);
    if (found.length === 0) return fail(`required test "${name}" not found`);
    if (found.some((c) => c.status !== 'pass')) {
      return fail(
        `required test "${name}" did not pass (${found.map((c) => c.status).join(', ')})`,
      );
    }
  }
  return { pass: true, detail: `${junit.passed} passed`, strength };
}
