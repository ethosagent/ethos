import type { TestCheck } from '@ethosagent/types';

/** Default cap on a report and the sandbox's default `limits.junitBytes` (docker-sandbox.ts imports this, so there is one value). */
export const JUNIT_DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

export interface JUnitSummary {
  tests: number;
  passed: number;
  failed: number;
  errored: number;
  skipped: number;
  cases: Array<{
    name: string;
    classname: string;
    status: 'pass' | 'fail' | 'error' | 'skip';
    /** The testcase's `file` attribute, else its nearest testsuite's; absent when neither has one. */
    file?: string;
    /** The nearest enclosing testsuite's `name`; absent when it has none. */
    suite?: string;
  }>;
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

const SKIPPED_ELEMENTS = new Set(['system-out', 'system-err', 'properties']);

type TokenKind = 'open' | 'close' | 'selfclose' | 'cdata' | 'comment' | 'pi' | 'text';

interface Token {
  kind: TokenKind;
  /** Raw element name as written (prefix included); used to match close tags. */
  name: string;
  /** Element name without its namespace prefix; '' for non-element tokens. */
  local: string;
  /** Null unless `collectAttrs` was requested for an open/selfclose tag. */
  attrs: Map<string, string> | null;
  /** Text tokens only: true when the text is all XML whitespace. */
  blank: boolean;
  end: number;
}

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13;
}

/** [A-Za-z0-9_:.-] */
function isNameCode(c: number): boolean {
  return (
    (c >= 97 && c <= 122) ||
    (c >= 65 && c <= 90) ||
    (c >= 48 && c <= 58) || // digits, ':'
    c === 95 ||
    c === 46 ||
    c === 45
  );
}

type TokenResult = Token | { error: string };

const MALFORMED = { error: 'malformed xml' } as const;

function tok(
  kind: TokenKind,
  end: number,
  name = '',
  local = '',
  attrs: Map<string, string> | null = null,
): Token {
  return { kind, name, local, attrs, blank: false, end };
}

const JUNIT_NAMES = new Set([
  'testsuites',
  'testsuite',
  'testcase',
  'failure',
  'error',
  'skipped',
  'system-out',
  'system-err',
  'properties',
]);

function isNameStart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95;
}

/**
 * Split an element name into its local part. Null when the name is ill-formed (must start with a
 * letter or `_`, at most one `:` with non-empty prefix and local part) or when it is a case variant of
 * a JUnit element (`Failure`, `TESTCASE`): XML is case-sensitive, so such a tag is not the JUnit one
 * and must not be silently ignored.
 */
function elementName(raw: string): { local: string } | null {
  const colon = raw.indexOf(':');
  if (colon !== raw.lastIndexOf(':')) return null;
  const local = colon < 0 ? raw : raw.slice(colon + 1);
  if (colon === 0 || (colon > 0 && !isNameStart(raw.charCodeAt(0)))) return null;
  if (local === '' || !isNameStart(local.charCodeAt(0))) return null;
  if (!isNameStart(raw.charCodeAt(0))) return null;
  if (JUNIT_NAMES.has(local.toLowerCase()) && !JUNIT_NAMES.has(local)) return null;
  return { local };
}

/**
 * The only place markup is recognised. Reads one token at `pos`; `{ error }` means ill-formed (DTD, unterminated
 * construct, `<!` other than CDATA/comment, raw `<` or unterminated quote in an attribute, duplicate
 * attribute, attribute without a value, junk in a closing tag). Every step advances, so a full walk
 * is linear. With `collectAttrs` false the attribute syntax is still validated but nothing is decoded.
 */
function nextToken(xml: string, pos: number, collectAttrs: boolean): TokenResult {
  const len = xml.length;
  if (xml.charCodeAt(pos) !== 60) {
    const lt = xml.indexOf('<', pos);
    const end = lt < 0 ? len : lt;
    let blank = true;
    for (let k = pos; k < end; k++) {
      if (!isSpace(xml.charCodeAt(k))) {
        blank = false;
        break;
      }
    }
    return { kind: 'text', name: '', local: '', attrs: null, blank, end };
  }
  const c1 = xml.charCodeAt(pos + 1);
  if (c1 === 33) {
    if (xml.startsWith('<![CDATA[', pos)) {
      const e = xml.indexOf(']]>', pos + 9);
      return e < 0 ? MALFORMED : tok('cdata', e + 3);
    }
    if (xml.startsWith('<!--', pos)) {
      const e = xml.indexOf('-->', pos + 4);
      return e < 0 ? MALFORMED : tok('comment', e + 3);
    }
    return { error: 'doctype not allowed' };
  }
  if (c1 === 63) {
    const e = xml.indexOf('?>', pos + 2);
    return e < 0 ? MALFORMED : tok('pi', e + 2);
  }
  const closing = c1 === 47;
  let i = pos + (closing ? 2 : 1);
  const nameStart = i;
  while (i < len && isNameCode(xml.charCodeAt(i))) i++;
  if (i === nameStart) return MALFORMED;
  const name = xml.slice(nameStart, i);
  const en = elementName(name);
  if (!en) return { error: `invalid element name <${name}>` };
  const local = en.local;
  const attrs = collectAttrs && !closing ? new Map<string, string>() : null;
  const seen = attrs ? null : new Set<string>();
  for (;;) {
    while (i < len && isSpace(xml.charCodeAt(i))) i++;
    if (i >= len) return MALFORMED;
    const c = xml.charCodeAt(i);
    if (c === 62) return tok(closing ? 'close' : 'open', i + 1, name, local, attrs);
    if (closing) return MALFORMED;
    if (c === 47) {
      return xml.charCodeAt(i + 1) === 62 ? tok('selfclose', i + 2, name, local, attrs) : MALFORMED;
    }
    const keyStart = i;
    while (i < len && isNameCode(xml.charCodeAt(i))) i++;
    if (i === keyStart) return MALFORMED;
    const key = xml.slice(keyStart, i);
    while (i < len && isSpace(xml.charCodeAt(i))) i++;
    if (xml.charCodeAt(i) !== 61) return MALFORMED;
    i++;
    while (i < len && isSpace(xml.charCodeAt(i))) i++;
    const q = xml.charCodeAt(i);
    if (q !== 34 && q !== 39) return MALFORMED;
    let j = i + 1;
    while (j < len) {
      const cj = xml.charCodeAt(j);
      if (cj === q) break;
      if (cj === 60) return MALFORMED;
      j++;
    }
    if (j >= len || (attrs ? attrs.has(key) : seen?.has(key))) return MALFORMED;
    seen?.add(key);
    attrs?.set(key, decode(xml.slice(i + 1, j)));
    i = j + 1;
  }
}

/**
 * Well-formedness-checked JUnit reader. A single tokenizer feeds an element stack: closing tags must
 * match, the document needs exactly one root, testcases cannot nest, and only direct children of a
 * testcase count as failure/error/skipped. system-out/system-err/properties subtrees are skipped by
 * depth, so nothing inside them (CDATA, comments, quoted `</x>`, nested elements) can reach the
 * results. DTDs are refused and only the five XML builtin entities are decoded, so XXE cannot occur.
 * Anything ill-formed returns `{ error }`; the walk is linear in the input.
 */
export function parseJUnit(
  input: string,
  maxBytes: number = JUNIT_DEFAULT_MAX_BYTES,
): JUnitSummary | { error: string; limit?: true } {
  if (Buffer.byteLength(input, 'utf8') > maxBytes)
    return { error: `junit xml larger than ${maxBytes} bytes`, limit: true };
  const xml = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  const cases: JUnitSummary['cases'] = [];
  const stack: Array<{ name: string; local: string; suite?: { name: string; file: string } }> = [];
  let cur: JUnitSummary['cases'][number] | null = null;
  let skipBase = -1; // stack depth at which the skipped element was opened; -1 when not skipping
  let rootSeen = false;
  let pos = 0;

  while (pos < xml.length) {
    const t = nextToken(xml, pos, skipBase < 0);
    if ('error' in t) return { error: t.error };
    const at = pos;
    pos = t.end;
    const depth = stack.length;

    if (t.kind === 'text' || t.kind === 'cdata') {
      if (depth === 0 && !(t.kind === 'text' && t.blank))
        return { error: 'content outside root element' };
      continue;
    }
    if (t.kind === 'comment' || t.kind === 'pi') continue;

    if (t.kind === 'close') {
      if (stack.pop()?.name !== t.name)
        return { error: `mismatched closing tag </${t.name}> at ${at}` };
      if (skipBase >= 0) {
        if (stack.length === skipBase) skipBase = -1;
        continue;
      }
      if (t.local === 'testcase' && cur) {
        cases.push(cur);
        cur = null;
      }
      continue;
    }

    // open or selfclose
    if (depth === 0) {
      if (rootSeen) return { error: 'multiple root elements' };
      if (t.local !== 'testsuite' && t.local !== 'testsuites') {
        return { error: 'root element must be testsuite or testsuites' };
      }
      rootSeen = true;
    }
    if (skipBase >= 0) {
      if (t.kind === 'open') stack.push({ name: t.name, local: t.local });
      continue;
    }
    const local = t.local;
    if (local === 'testcase') {
      if (cur) return { error: 'nested testcase' };
      const suite = [...stack].reverse().find((s) => s.suite !== undefined)?.suite;
      const file = t.attrs?.get('file') || suite?.file || '';
      const made: JUnitSummary['cases'][number] = {
        name: t.attrs?.get('name') ?? '',
        classname: t.attrs?.get('classname') ?? '',
        status: 'pass' as CaseStatus,
        ...(file === '' ? {} : { file }),
        ...(suite?.name ? { suite: suite.name } : {}),
      };
      if (t.kind === 'selfclose') cases.push(made);
      else cur = made;
    } else if (cur && stack[depth - 1]?.local === 'testcase') {
      if (local === 'failure') cur.status = 'fail';
      else if (local === 'error') cur.status = 'error';
      else if (local === 'skipped' && cur.status === 'pass') cur.status = 'skip';
    }
    if (t.kind === 'open') {
      if (SKIPPED_ELEMENTS.has(local)) skipBase = depth;
      stack.push({
        name: t.name,
        local: t.local,
        ...(local === 'testsuite'
          ? { suite: { name: t.attrs?.get('name') ?? '', file: t.attrs?.get('file') ?? '' } }
          : {}),
      });
    }
  }
  if (stack.length > 0) return { error: `unclosed element <${stack[stack.length - 1]?.name}>` };
  if (!rootSeen) return { error: 'no root element' };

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
  const min = Math.max(1, check.minPassed ?? 1);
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

/** A test source file by name: `*.test.*` / `*.spec.*` / `*-test.*` JS or TS, `test_*.py`, `*_test.py`, `*_test.go`, or a JS/TS file under `__tests__/`. */
const TEST_FILE_RE =
  /(^|\/)(test_[^/]*\.py|[^/]*_test\.(py|go)|[^/]*[._-](test|spec)\.[cm]?[jt]sx?|__tests__\/[^/]+\.[cm]?[jt]sx?)$/i;
export const isTestFilePath = (path: string): boolean =>
  TEST_FILE_RE.test(path.replace(/\\/g, '/'));

const norm = (s: string) => s.replace(/\\/g, '/').toLowerCase();

/**
 * Whether a case belongs to `path`: its `file` ends with the path, or its classname or suite names the path
 * itself, its dotted module form (`tests.test_api`), or its file stem as one segment (`test_api`).
 */
function caseOf(c: JUnitSummary['cases'][number], path: string): boolean {
  const p = norm(path);
  const noExt = p.replace(/\.[^./]+$/, '');
  const dotted = noExt.replace(/\//g, '.');
  const stem = noExt.split('/').pop() ?? '';
  if (c.file !== undefined) {
    const f = norm(c.file);
    if (f === p || f.endsWith(`/${p}`)) return true;
  }
  for (const raw of [c.classname, c.suite ?? '']) {
    if (raw === '') continue;
    const s = norm(raw);
    if (s.includes(p) || s === dotted || s.startsWith(`${dotted}.`) || s.endsWith(`.${dotted}`)) {
      return true;
    }
    if (s.includes(`.${dotted}.`) || (stem !== '' && s.split(/[/.:\s]+/).includes(stem))) {
      return true;
    }
  }
  return false;
}

/**
 * Which locked test files ran no case in a report. `attributed` is false when no case carries a `file` and no
 * case matches any of the files (`caseOf`): the report cannot tell files apart, so nothing is called unseen.
 * The verifier's `locked_tests_unseen` flag (verifier.ts, `lockedTestsUnseen`). Pinned by junit.test.ts
 * "locked test attribution" and verifier-infra-changed.test.ts "locked_tests_unseen".
 * LIMITATION (no enforcer): attribution is by name; a runner that names suites after `describe` titles and
 * writes no `file` attribute is `attributed: false`, and a stem shared by two files counts for both.
 */
export function lockedTestCoverage(
  files: readonly string[],
  cases: JUnitSummary['cases'],
): { attributed: boolean; unseen: string[] } {
  const seen = files.filter((f) => cases.some((c) => caseOf(c, f)));
  const attributed = seen.length > 0 || cases.some((c) => c.file !== undefined);
  return { attributed, unseen: attributed ? files.filter((f) => !seen.includes(f)) : [] };
}
