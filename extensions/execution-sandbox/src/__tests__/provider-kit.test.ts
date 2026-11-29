// The Wave 2 provider kit (src/provider-helpers.ts, cidr.ts `openAsV4Allowlist`, box-spec.ts
// `explicitTemplate`, seed.ts `shellQuote`, egress.ts `acceptsUnfilteredEgress`): the pieces the
// five adapters share instead of each keeping a copy.
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { DEPLOYMENT_DEFAULT_TEMPLATE, explicitTemplate } from '../box-spec';
import { openAsV4Allowlist } from '../cidr';
import { acceptsUnfilteredEgress } from '../egress';
import {
  callWith,
  cappedSink,
  createdAtOrNow,
  EXEC_TRUNCATION_MARKER,
  ensureWorkspaceRoot,
  isGone,
  matchesTags,
  narrowFor,
  providerErrorMapper,
} from '../provider-helpers';
import { shellQuote } from '../seed';

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly kind?: string,
  ) {
    super(`status ${status}`);
  }
}

const toError = providerErrorMapper<ApiError>({
  label: 'Acme',
  parse: (e) => (e instanceof ApiError ? e : undefined),
  getName: (e) => e.kind,
  getStatus: (e) => e.status,
  byName: { busy_now: ['busy', true] },
  byStatus: { 404: ['not_found', false] },
  serverErrorsRetry: true,
  describe: (e) => `Acme ${e.status}: ${e.message}`,
});

describe('providerErrorMapper', () => {
  it('name first, then status, then a 5xx fallback, else unknown', () => {
    expect(toError(new ApiError(404, 'busy_now'))).toMatchObject({ code: 'busy', retryable: true });
    expect(toError(new ApiError(404))).toMatchObject({
      code: 'not_found',
      message: 'Acme 404: status 404',
    });
    expect(toError(new ApiError(503))).toMatchObject({ code: 'unavailable', retryable: true });
    expect(toError(new ApiError(418))).toMatchObject({ code: 'unknown', retryable: false });
  });

  it('passes a typed error through and names an unreadable one', () => {
    const typed = new SandboxProviderError('quota', true, 'x');
    expect(toError(typed)).toBe(typed);
    expect(toError('boom')).toMatchObject({ code: 'unknown', message: 'Acme: boom' });
  });

  it('a prototype key is never a table hit', () => {
    expect(toError(new ApiError(418, 'toString')).code).toBe('unknown');
  });

  it('isGone maps first when given a mapper', () => {
    expect(isGone(new ApiError(404), toError)).toBe(true);
    expect(isGone(new ApiError(404))).toBe(false);
    expect(isGone(new SandboxProviderError('not_found', false, 'x'))).toBe(true);
  });
});

describe('callWith and narrowFor', () => {
  it('maps a call failure, never the client one', async () => {
    const call = callWith(async () => 'client', toError);
    expect(await call(async (c) => `${c}!`)).toBe('client!');
    await expect(call(async () => Promise.reject(new ApiError(404)))).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('refuses a shape that does not match as unknown, naming the provider', () => {
    const narrow = narrowFor('Acme');
    const schema = {
      safeParse: (v: unknown) =>
        typeof v === 'string' ? { success: true as const, data: v } : { success: false as const },
    };
    expect(narrow(schema, 'ok', 'box')).toBe('ok');
    expect(() => narrow(schema, 1, 'box')).toThrowError('Acme returned an unexpected box');
  });
});

describe('list helpers', () => {
  it('matchesTags wants every tag', () => {
    expect(matchesTags({ a: '1', b: '2' }, { a: '1' })).toBe(true);
    expect(matchesTags({ a: '1' }, { a: '1', b: '2' })).toBe(false);
    expect(matchesTags(undefined, {})).toBe(true);
    expect(matchesTags(null, { a: '1' })).toBe(false);
  });

  it('createdAtOrNow: an unreadable time is now', () => {
    expect(createdAtOrNow(5, 9)).toBe(5);
    for (const bad of [undefined, Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      expect(createdAtOrNow(bad, 9)).toBe(9);
    }
  });
});

describe('ensureWorkspaceRoot', () => {
  const logger = { warned: [] as string[] };
  const base = {
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (m: string) => logger.warned.push(m),
      error: () => undefined,
      child: () => base.logger,
    },
    cleanupLabel: 'acme: delete',
    ids: { id: 'b1' },
    toError,
  };

  it('runs the default command once and cleans up nothing on success', async () => {
    const cmds: string[] = [];
    let cleaned = 0;
    await ensureWorkspaceRoot({
      ...base,
      run: async (c) => {
        cmds.push(c);
        return { exitCode: 0 };
      },
      cleanup: async () => {
        cleaned++;
      },
    });
    expect(cmds).toEqual(['mkdir -p /workspace']);
    expect(cleaned).toBe(0);
  });

  it('a non-zero exit removes the box and throws the mapped error; a failed removal is logged', async () => {
    const err = await ensureWorkspaceRoot({
      ...base,
      command: 'custom',
      run: async () => ({ exitCode: 2 }),
      cleanup: async () => Promise.reject(new Error('gone')),
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unknown' });
    expect(String((err as Error).message)).toContain('mkdir -p /workspace exited 2');
    expect(logger.warned).toEqual(['acme: delete after a failed workspace mkdir failed']);
  });
});

describe('cappedSink', () => {
  it('keeps at most cap per stream, marks the cut once, drops the rest', () => {
    const out = { stdout: '', stderr: '' };
    const sink = cappedSink(
      { stdout: (d) => (out.stdout += d), stderr: (d) => (out.stderr += d) },
      4,
    );
    sink.stdout('ab');
    sink.stdout('cdef');
    sink.stdout('more');
    sink.stderr('xy');
    expect(out.stdout).toBe(`abcd${EXEC_TRUNCATION_MARKER}`);
    expect(out.stderr).toBe('xy');
  });
});

describe('openAsV4Allowlist', () => {
  it('the IPv4 space minus the floor and the denies; IPv6 needs no carving; a hostname refuses', () => {
    const r = openAsV4Allowlist(['10.0.0.0/8', 'fd00::/8']);
    if (!('cidrs' in r)) throw new Error('expected cidrs');
    expect(r.cidrs).not.toContain('0.0.0.0/0');
    expect(r.cidrs.some((c) => c.startsWith('10.'))).toBe(false);
    expect(openAsV4Allowlist(['evil.example'])).toEqual({
      refuse: "deny entry 'evil.example' is a hostname, not a CIDR",
    });
  });

  it('a memoised answer is a copy: mutating it changes nothing', () => {
    const a = openAsV4Allowlist([]);
    if (!('cidrs' in a)) throw new Error('expected cidrs');
    const n = a.cidrs.length;
    a.cidrs.length = 0;
    const b = openAsV4Allowlist([]);
    expect('cidrs' in b && b.cidrs.length).toBe(n);
  });

  it('with an allow list, subtracts from it instead', () => {
    expect(openAsV4Allowlist(['10.0.0.0/9'], [{ start: 10n << 24n, end: 11n << 24n }])).toEqual({
      cidrs: ['10.128.0.0/9'],
    });
  });
});

describe('small shared pieces', () => {
  it('explicitTemplate: the override, else the spec unless it is the placeholder', () => {
    expect(explicitTemplate({ template: DEPLOYMENT_DEFAULT_TEMPLATE })).toBeUndefined();
    expect(explicitTemplate({ template: 'img' })).toBe('img');
    expect(explicitTemplate({ template: 'img' }, 'op')).toBe('op');
  });

  it("shellQuote single-quotes and writes ' as '\\''", () => {
    expect(shellQuote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
  });

  it('acceptsUnfilteredEgress reads only the literal true', () => {
    expect(acceptsUnfilteredEgress({ acceptUnfilteredEgress: 'true' })).toBe(true);
    expect(acceptsUnfilteredEgress({ acceptUnfilteredEgress: 'yes' })).toBe(false);
    expect(acceptsUnfilteredEgress(undefined)).toBe(false);
  });
});
