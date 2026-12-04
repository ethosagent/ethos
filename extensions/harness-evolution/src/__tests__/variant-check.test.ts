import { describe, expect, it, vi } from 'vitest';
import type { SurfaceInput } from '../surface';
import type { VariantChecks } from '../types';
import { checkVariant } from '../variant-check';

const SOUL = '# Core\nrules\n# Expression\nbe brief\n';
const ROOT = { 'SOUL.md': SOUL, 'toolset.yaml': '- read_file\n', 'config.yaml': 'name: X\n' };
const noHits: SurfaceInput['textChecks'] = { secrets: () => false, injection: () => false };

function input(child: Record<string, string | null>, checks: VariantChecks, textChecks = noHits) {
  return {
    epochRoot: ROOT,
    child,
    hasSkillsDir: false,
    textChecks,
    checks,
    personalityId: 'sage',
  };
}

describe('checkVariant', () => {
  it('passes when surface and checks pass', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    expect(await checkVariant(input({ ...ROOT }, { validate }))).toEqual({ ok: true });
    expect(validate).toHaveBeenCalledOnce();
  });

  it('refuses at the surface BEFORE the checks run, marking secrets leaky', async () => {
    const validate = vi.fn(async () => ({ ok: true as const }));
    const res = await checkVariant(
      input(
        { ...ROOT, 'SOUL.md': '# Core\nrules\n# Expression\nsk-live\n' },
        { validate },
        {
          secrets: (s) => s.includes('sk-live'),
          injection: () => false,
        },
      ),
    );
    expect(res).toMatchObject({ ok: false, stage: 'surface', code: 'secret', leaky: true });
    expect(validate).not.toHaveBeenCalled();
  });

  it('reports a failed loader check as stage "check", not leaky', async () => {
    const res = await checkVariant(
      input({ ...ROOT }, { validate: async () => ({ ok: false, code: 'loader', detail: 'bad' }) }),
    );
    expect(res).toEqual({ ok: false, stage: 'check', code: 'loader', detail: 'bad', leaky: false });
  });
});
