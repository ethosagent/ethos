import { describe, expect, it } from 'vitest';
import { parseCreatorSpecJson, parseSpecJson, resolveVerifierInput } from '../spec-json';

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

describe('parseCreatorSpecJson', () => {
  it('accepts the CLI/tool spec shape: version and threshold are optional (the server fills them)', () => {
    const { version: _v, threshold: _t, ...bare } = SPEC;
    const ok = parseCreatorSpecJson(JSON.stringify(bare));
    expect(ok.ok && ok.spec).toEqual(bare);
    // The strict editor parser still wants the full shape.
    expect(parseSpecJson(JSON.stringify(bare)).ok).toBe(false);
  });

  it('still rejects a wrong version and a malformed check list', () => {
    expect(parseCreatorSpecJson(JSON.stringify({ ...SPEC, version: 2 })).ok).toBe(false);
    expect(parseCreatorSpecJson(JSON.stringify({ checks: 'x', rubric: [] })).ok).toBe(false);
    expect(parseCreatorSpecJson('{nope').ok).toBe(false);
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

  it('a spec written without version or threshold is accepted', () => {
    const { version: _v, threshold: _t, ...bare } = SPEC;
    expect(resolveVerifierInput({ ...base, specJson: JSON.stringify(bare) })).toEqual({
      ok: true,
      value: { verifierSpec: bare },
    });
  });
});
