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

const NAME_CHAR = /[\w:.-]/;
const SKIPPED_ELEMENTS = new Set(['system-out', 'system-err', 'properties']);

interface Tag {
  closing: boolean;
  name: string;
  selfClosing: boolean;
  attrs: Map<string, string>;
  end: number;
}

/** Parse one tag starting at `<` (index `at`). Returns null when the markup is malformed. */
function readTag(xml: string, at: number): Tag | null {
  let i = at + 1;
  const closing = xml[i] === '/';
  if (closing) i++;
  const nameStart = i;
  while (i < xml.length && NAME_CHAR.test(xml[i] as string)) i++;
  if (i === nameStart) return null;
  const name = xml.slice(nameStart, i);
  const attrs = new Map<string, string>();
  for (;;) {
    while (i < xml.length && /\s/.test(xml[i] as string)) i++;
    const c = xml[i];
    if (c === undefined) return null;
    if (c === '>') return { closing, name, selfClosing: false, attrs, end: i + 1 };
    if (c === '/') {
      if (xml[i + 1] !== '>') return null;
      return { closing, name, selfClosing: true, attrs, end: i + 2 };
    }
    if (closing) return null;
    const keyStart = i;
    while (i < xml.length && NAME_CHAR.test(xml[i] as string)) i++;
    if (i === keyStart) return null;
    const key = xml.slice(keyStart, i);
    while (i < xml.length && /\s/.test(xml[i] as string)) i++;
    if (xml[i] !== '=') return null;
    i++;
    while (i < xml.length && /\s/.test(xml[i] as string)) i++;
    const q = xml[i];
    if (q !== '"' && q !== "'") return null;
    const close = xml.indexOf(q, i + 1);
    if (close < 0) return null;
    if (attrs.has(key)) return null;
    attrs.set(key, decode(xml.slice(i + 1, close)));
    i = close + 1;
  }
}

/**
 * Tiny JUnit scanner: testcase elements with failure/error/skipped children. One forward pass
 * (every step advances past what it consumed, so cost is linear in the input). Malformed markup
 * returns `{ error }` rather than a best-effort parse. DTDs are refused outright and only the five
 * XML builtin entities are decoded, so external entity expansion (XXE) cannot occur. Comments, CDATA,
 * system-out/err and properties are skipped so their content can never forge a testcase.
 */
export function parseJUnit(xml: string): JUnitSummary | { error: string } {
  if (Buffer.byteLength(xml, 'utf8') > MAX_XML_BYTES)
    return { error: 'junit xml larger than 1 MiB' };
  if (/<!\s*(?:doctype|entity)/i.test(xml)) return { error: 'doctype not allowed' };

  const cases: JUnitSummary['cases'] = [];
  let cur: { name: string; classname: string; status: CaseStatus } | null = null;
  let pos = 0;

  for (;;) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) break;
    const skipTo = (term: string, from: number): boolean => {
      const e = xml.indexOf(term, from);
      if (e < 0) return false;
      pos = e + term.length;
      return true;
    };
    /** Walk to the real `</name>`, stepping over CDATA/comments/PIs so their text cannot close it. */
    const skipElement = (name: string): boolean => {
      const close = `</${name}`;
      for (;;) {
        const at = xml.indexOf('<', pos);
        if (at < 0) return false;
        if (xml.startsWith('<![CDATA[', at)) {
          if (!skipTo(']]>', at + 9)) return false;
        } else if (xml.startsWith('<!--', at)) {
          if (!skipTo('-->', at + 4)) return false;
        } else if (xml.startsWith('<?', at)) {
          if (!skipTo('?>', at + 2)) return false;
        } else if (xml.startsWith(close, at) && /[\s>]/.test(xml[at + close.length] ?? '')) {
          const gt = xml.indexOf('>', at + close.length);
          if (gt < 0) return false;
          pos = gt + 1;
          return true;
        } else {
          pos = at + 1;
        }
      }
    };
    if (xml.startsWith('<![CDATA[', lt)) {
      if (!skipTo(']]>', lt + 9)) return { error: 'unterminated CDATA section' };
      continue;
    }
    if (xml.startsWith('<!--', lt)) {
      if (!skipTo('-->', lt + 4)) return { error: 'unterminated comment' };
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      if (!skipTo('?>', lt + 2)) return { error: 'unterminated processing instruction' };
      continue;
    }
    const tag = readTag(xml, lt);
    if (!tag) return { error: 'malformed xml' };
    pos = tag.end;
    if (SKIPPED_ELEMENTS.has(tag.name) && !tag.closing && !tag.selfClosing) {
      if (!skipElement(tag.name)) return { error: `unterminated <${tag.name}>` };
      continue;
    }
    if (tag.name === 'testcase') {
      if (tag.closing) {
        if (cur) cases.push(cur);
        cur = null;
        continue;
      }
      if (cur) cases.push(cur);
      cur = {
        name: tag.attrs.get('name') ?? '',
        classname: tag.attrs.get('classname') ?? '',
        status: 'pass',
      };
      if (tag.selfClosing) {
        cases.push(cur);
        cur = null;
      }
    } else if (cur && !tag.closing) {
      if (tag.name === 'failure') cur.status = 'fail';
      else if (tag.name === 'error') cur.status = 'error';
      else if (tag.name === 'skipped' && cur.status === 'pass') cur.status = 'skip';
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
