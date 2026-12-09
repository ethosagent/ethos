import type { Matcher } from '@ethosagent/types';

/** Matchers evaluate on at most this many characters of captured output. */
export const MAX_MATCH_CHARS = 1024 * 1024;
const MAX_REGEX_PATTERN = 200;
/** Finite decimal literals only: no Infinity, hex, binary or empty string. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const KEY = /^[\w$-]+/;

export interface MatchResult {
  ok: boolean;
  detail: string;
}

/**
 * Read a value from parsed JSON. Supported syntax is exactly `$`, `.key`, `[n]` and `["key"]`;
 * anything else (wildcards, recursive descent, filters, slices) yields `undefined`.
 * Only own properties are followed, so `$.constructor` never reaches the prototype chain.
 */
export function jsonPathGet(root: unknown, path: string): unknown {
  if (!path.startsWith('$')) return undefined;
  let cur: unknown = root;
  let i = 1;
  while (i < path.length) {
    const rest = path.slice(i);
    let key: string | number;
    if (rest.startsWith('.')) {
      const m = KEY.exec(rest.slice(1));
      if (!m) return undefined;
      key = m[0];
      i += 1 + m[0].length;
    } else if (rest.startsWith('["')) {
      const end = rest.indexOf('"]', 2);
      if (end < 0) return undefined;
      key = rest.slice(2, end);
      i += end + 2;
    } else if (rest.startsWith('[')) {
      const m = /^\[(\d+)\]/.exec(rest);
      if (!m?.[1]) return undefined;
      key = Number(m[1]);
      i += m[0].length;
    } else {
      return undefined;
    }
    if (typeof key === 'number') {
      if (!Array.isArray(cur) || key >= cur.length) return undefined;
      cur = cur[key];
    } else {
      if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      if (!Object.hasOwn(cur, key)) return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
  }
  return cur;
}

type Parsed = { ok: true; value: unknown } | { ok: false; detail: string };

function parseJson(text: string): Parsed {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, detail: 'output is not valid JSON' };
  }
}

/** `$rows`: number of non-empty lines after the first (header) line of CSV text. */
function csvDataRows(text: string): number {
  const lines = text.split(/\r?\n/);
  return lines.slice(1).filter((l) => l.trim() !== '').length;
}

function compare(cmp: '==' | '!=' | '<' | '<=' | '>' | '>=', a: number, b: number): boolean {
  switch (cmp) {
    case '==':
      return a === b;
    case '!=':
      return a !== b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    case '>=':
      return a >= b;
  }
}

function show(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 80 ? `${s.slice(0, 80)}...` : s;
}

function evalNumber(m: Extract<Matcher, { op: 'number' }>, text: string): MatchResult {
  let raw: unknown;
  if (m.path === '$rows') {
    raw = csvDataRows(text);
  } else if (m.path !== undefined) {
    const parsed = parseJson(text);
    if (!parsed.ok) return { ok: false, detail: parsed.detail };
    raw = jsonPathGet(parsed.value, m.path);
    if (raw === undefined) return { ok: false, detail: `path ${m.path} not found in JSON output` };
  } else {
    raw = text.trim();
  }
  let n = Number.NaN;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && DECIMAL.test(raw.trim())) n = Number(raw.trim());
  if (!Number.isFinite(n)) return { ok: false, detail: `value ${show(raw)} is not a number` };
  const ok = compare(m.cmp, n, m.value);
  return { ok, detail: `${n} ${m.cmp} ${m.value} is ${ok}` };
}

const MAX_EXPECTED_SHOWN = 200;

/** The locked expected value for a failure message: clipped, single-line (JSON escapes newlines). */
function expectedText(s: string): string {
  const clipped = s.length > MAX_EXPECTED_SHOWN ? `${s.slice(0, MAX_EXPECTED_SHOWN)}...` : s;
  return JSON.stringify(clipped);
}

export interface EvaluateOptions {
  /** True when an upstream byte ceiling (`withByteCeiling`) cut the stream: the text is incomplete. */
  truncated?: boolean;
  /** What the text is, for failure messages ("stdout", "stderr", "body"); default "output". */
  subject?: string;
}

/**
 * Evaluate a matcher on captured output. Runs in the runner, never in the sandbox
 * (decisions D1). Fails closed: text longer than 1 MiB, or text the caller reports as `truncated`,
 * makes EVERY op return ok:false, because a prefix proves nothing (padding must not forge
 * `not_contains`). Never throws.
 */
export function evaluateMatcher(m: Matcher, text: string, opts?: EvaluateOptions): MatchResult {
  const subject = opts?.subject ?? 'output';
  if (opts?.truncated || text.length > MAX_MATCH_CHARS) {
    return { ok: false, detail: `${subject} exceeds 1 MiB; cannot be evaluated` };
  }
  const t = text;
  try {
    switch (m.op) {
      case 'equals': {
        const ok = m.trim ? t.trim() === m.value.trim() : t === m.value;
        return {
          ok,
          detail: ok
            ? `${subject} equals expected value`
            : `${subject} must equal ${expectedText(m.value)}${m.trim ? ' (trimmed)' : ''} but does not`,
        };
      }
      case 'contains': {
        const ok = t.includes(m.value);
        return {
          ok,
          detail: ok
            ? `${subject} contains expected text`
            : `${subject} must contain ${expectedText(m.value)} but does not`,
        };
      }
      case 'not_contains': {
        const ok = !t.includes(m.value);
        return {
          ok,
          detail: ok
            ? `${subject} omits forbidden text`
            : `${subject} must not contain ${expectedText(m.value)} but does`,
        };
      }
      case 'regex': {
        if (m.pattern.length > MAX_REGEX_PATTERN) {
          return {
            ok: false,
            detail: `regex pattern longer than ${MAX_REGEX_PATTERN} chars refused`,
          };
        }
        let re: RegExp;
        try {
          re = new RegExp(m.pattern, m.flags ?? '');
        } catch {
          return { ok: false, detail: 'regex pattern does not compile' };
        }
        const ok = re.test(t);
        return {
          ok,
          detail: ok
            ? `${subject} matches regex`
            : `${subject} must match regex ${expectedText(`/${m.pattern}/${m.flags ?? ''}`)} but does not`,
        };
      }
      case 'json_equals': {
        const parsed = parseJson(t);
        if (!parsed.ok) return { ok: false, detail: parsed.detail };
        const got = jsonPathGet(parsed.value, m.path);
        if (got === undefined)
          return { ok: false, detail: `path ${m.path} not found in JSON output` };
        const ok = got === m.value;
        return {
          ok,
          detail: ok
            ? `${m.path} equals ${show(m.value)}`
            : `${m.path} is ${show(got)}, expected ${show(m.value)}`,
        };
      }
      case 'number':
        return evalNumber(m, t);
      default:
        return { ok: false, detail: 'unknown matcher op' };
    }
  } catch {
    return { ok: false, detail: 'matcher failed to evaluate' };
  }
}
