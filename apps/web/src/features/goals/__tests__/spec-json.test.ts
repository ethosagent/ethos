import { describe, expect, it } from 'vitest';
import { parseSpecJson, resolveVerifierInput } from '../spec-json';

const SPEC = {
  version: 1,
  checks: [
    {
      id: 'unit',
      kind: 'command',
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains', value: 'ok' },
    },
  ],
  rubric: [],
  threshold: 0.8,
};

describe('parseSpecJson', () => {
  it('parseSpecJson rejects non-JSON and an invalid spec with the CheckApproval messages; accepts a valid spec', () => {
    const bad = parseSpecJson('{nope');
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toMatch(/^Not valid JSON: /);

    const invalid = parseSpecJson(JSON.stringify({ version: 1, checks: 'x', rubric: [] }));
    expect(invalid.ok).toBe(false);
    expect(!invalid.ok && invalid.error).toMatch(/^Not a valid spec: checks: /);

    const ok = parseSpecJson(JSON.stringify(SPEC));
    expect(ok.ok && ok.spec.checks[0]?.id).toBe('unit');
  });
});

describe('resolveVerifierInput', () => {
  const base = { specJson: '', skipVerify: false, hasCriteria: false };

  it('sends nothing, or verify:false, when no spec was written', () => {
    expect(resolveVerifierInput(base)).toEqual({ ok: true, value: {} });
    expect(resolveVerifierInput({ ...base, skipVerify: true })).toEqual({
      ok: true,
      value: { verify: false },
    });
  });

  it('refuses a spec with criteria, or with skip, and parses a lone spec', () => {
    const specJson = JSON.stringify(SPEC);
    expect(resolveVerifierInput({ ...base, specJson, hasCriteria: true })).toMatchObject({
      ok: false,
      error: 'Use either the criteria above or verifier checks, not both.',
    });
    expect(resolveVerifierInput({ ...base, specJson, skipVerify: true }).ok).toBe(false);
    const ok = resolveVerifierInput({ ...base, specJson });
    expect(ok.ok && ok.value.verifierSpec?.checks).toHaveLength(1);
  });
});
