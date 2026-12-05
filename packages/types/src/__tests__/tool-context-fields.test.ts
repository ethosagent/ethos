import { describe, expect, it } from 'vitest';

describe('ToolContext shape', () => {
  it('has llm field in the type definition', () => {
    // Compile-time assertion: if llm is removed from ToolContext, this file
    // will fail to typecheck. The runtime assertion is a placeholder.
    type AssertHasLlm = import('../tool').ToolContext extends { llm?: unknown } ? true : never;
    const _check: AssertHasLlm = true;
    expect(_check).toBe(true);
  });
});

// plan personality-memory-boundary G1 — `roomAudience` and `initiator` are
// optional ToolContext fields (Tool contract, two-maintainer sign-off). These
// pin the exact types, not just the key: `Equal` fails typecheck if either is
// removed, made required, or widened, and the `ToolExecuteRequest` mirror must
// match so the transport hop cannot drop or reshape them.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Ctx = import('../tool').ToolContext;
type Req = import('../tool').ToolExecuteRequest;

describe('ToolContext audience fields', () => {
  it('roomAudience is optional and typed private | shared, mirrored on the request', () => {
    const exact: Equal<Ctx['roomAudience'], 'private' | 'shared' | undefined> = true;
    const optional: Equal<
      Pick<Ctx, 'roomAudience'>,
      { roomAudience?: 'private' | 'shared' }
    > = true;
    const mirrored: Equal<Req['roomAudience'], Ctx['roomAudience']> = true;
    expect([exact, optional, mirrored]).toEqual([true, true, true]);
  });

  it('initiator is optional and typed user | system, mirrored on the request', () => {
    const exact: Equal<Ctx['initiator'], 'user' | 'system' | undefined> = true;
    const optional: Equal<Pick<Ctx, 'initiator'>, { initiator?: 'user' | 'system' }> = true;
    const mirrored: Equal<Req['initiator'], Ctx['initiator']> = true;
    expect([exact, optional, mirrored]).toEqual([true, true, true]);
  });
});

// plan 08 D7 — `ToolResult.images` is an optional field on the ok variant
// (Tool contract, two-maintainer sign-off). Pins the exact element type so the
// field cannot be removed, made required, or widened to other media types
// without this test failing typecheck.
type OkResult = Extract<import('../tool').ToolResult, { ok: true }>;

describe('ToolResult ok-variant images', () => {
  it('images is optional and a readonly array of png/jpeg base64 blocks', () => {
    const exact: Equal<
      OkResult['images'],
      | ReadonlyArray<{ mediaType: 'image/png' | 'image/jpeg'; data: string; filename?: string }>
      | undefined
    > = true;
    const optional: Equal<
      Pick<OkResult, 'images'>,
      {
        images?: ReadonlyArray<{
          mediaType: 'image/png' | 'image/jpeg';
          data: string;
          filename?: string;
        }>;
      }
    > = true;
    expect([exact, optional]).toEqual([true, true]);
  });
});

// plan actionable-failures D1/D4 — `remedy?: ToolRemedy` is an optional field
// on the `not_available` and `execution_failed` failed variants only (Tool
// contract, two-maintainer sign-off). `input_invalid` is the model's own call
// to fix and `STALE_WRITE` has its own retry contract, so neither carries it.
type FailedResult = Extract<import('../tool').ToolResult, { ok: false }>;
type FailedOf<C extends FailedResult['code']> = Extract<FailedResult, { code: C }>;

describe('ToolResult failed-variant remedy', () => {
  it('not_available and execution_failed carry an optional ToolRemedy', () => {
    type Remedy = import('../remedy').ToolRemedy;
    const na: Equal<FailedOf<'not_available'>['remedy'], Remedy | undefined> = true;
    const naOptional: Equal<Pick<FailedOf<'not_available'>, 'remedy'>, { remedy?: Remedy }> = true;
    const ef: Equal<FailedOf<'execution_failed'>['remedy'], Remedy | undefined> = true;
    const efOptional: Equal<
      Pick<FailedOf<'execution_failed'>, 'remedy'>,
      { remedy?: Remedy }
    > = true;
    expect([na, naOptional, ef, efOptional]).toEqual([true, true, true, true]);
  });

  it('input_invalid and STALE_WRITE do not carry a remedy', () => {
    const inputInvalid: 'remedy' extends keyof FailedOf<'input_invalid'> ? false : true = true;
    const staleWrite: 'remedy' extends keyof FailedOf<'STALE_WRITE'> ? false : true = true;
    expect([inputInvalid, staleWrite]).toEqual([true, true]);
  });
});
