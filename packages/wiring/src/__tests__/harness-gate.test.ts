import { describe, expect, it } from 'vitest';
import { evolutionGate } from '../harness';

const base = {
  enabled: true,
  personalities: ['coder'],
  evalMode: 'dry' as const,
};

const refuse = (s: Partial<typeof base>, id: string, kind: 'builtin' | 'user' | null) => {
  try {
    evolutionGate({ ...base, ...s }, id, kind);
    return null;
  } catch (err) {
    return err as { code: string; cause: string; action: string };
  }
};

describe('evolutionGate', () => {
  it('refuses when evolution.enabled is false', () => {
    const e = refuse({ enabled: false }, 'coder', 'user');
    expect(e?.code).toBe('CONFIG_INVALID');
    expect(e?.action).toContain('evolution.enabled: true');
  });

  it('refuses a personality not listed in evolution.personalities', () => {
    const e = refuse({}, 'sage', 'user');
    expect(e?.cause).toContain('evolution.personalities');
  });

  it('refuses a built-in personality with a duplicate hint (D16)', () => {
    const e = refuse({ personalities: ['researcher'] }, 'researcher', 'builtin');
    expect(e?.code).toBe('PERSONALITY_READ_ONLY');
    expect(e?.action).toContain('ethos personality duplicate');
  });

  it('refuses an unknown personality', () => {
    expect(refuse({ personalities: ['ghost'] }, 'ghost', null)?.code).toBe('PERSONALITY_NOT_FOUND');
  });

  it('lets sandbox eval mode through: the attestation check at loop creation is the enforcer (H1)', () => {
    expect(refuse({ evalMode: 'sandbox' as never }, 'coder', 'user')).toBeNull();
  });

  it('refusal codes: details.refusal maps the web service by code', () => {
    const code = (s: Partial<typeof base>, id: string, k: 'builtin' | 'user' | null) =>
      (refuse(s, id, k) as { details?: { refusal?: string } } | null)?.details?.refusal;
    expect(code({ enabled: false }, 'coder', 'user')).toBe('evolution_disabled');
    expect(code({}, 'sage', 'user')).toBe('not_opted_in');
    expect(code({ personalities: ['r'] }, 'r', 'builtin')).toBe('built_in');
    expect(code({ personalities: ['g'] }, 'g', null)).toBe('not_found');
  });

  it('accepts an enabled, listed, user personality', () => {
    expect(refuse({}, 'coder', 'user')).toBeNull();
  });
});
