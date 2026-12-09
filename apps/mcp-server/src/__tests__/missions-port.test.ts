import type { PersonalityRegistry } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createMissionsClientPort } from '../missions-port';

// Review fix 5.5 B1: the shared port refuses an option number too (defence in depth behind
// tools/missions.ts and apps/acp-server/src/missions.ts). Enforcer: `createMissionsClientPort`.

function build() {
  const answerQuestion = vi.fn(async () => ({ ok: true as const, kind: 'answered' }));
  const port = createMissionsClientPort({
    // biome-ignore lint/suspicious/noExplicitAny: a stub of the few runtime methods the answer path touches
    runtime: { answerQuestion } as any,
    personalities: { get: () => undefined } as unknown as Pick<PersonalityRegistry, 'get'>,
    enabled: async () => true,
    // biome-ignore lint/suspicious/noExplicitAny: never called on the answer path
    statusOf: (() => ({ sentence: '', verb: null })) as any,
    actor: 'cli',
  });
  return { port, answerQuestion };
}

describe('missions client port resume and undo (MSN-001)', () => {
  it('refuses resume and undo with owner_surface_required and never reaches the runtime', async () => {
    const transition = vi.fn();
    const undoAction = vi.fn();
    const port = createMissionsClientPort({
      // biome-ignore lint/suspicious/noExplicitAny: a stub of the runtime methods the refused paths must not touch
      runtime: { transition, undoAction, open: vi.fn() } as any,
      personalities: { get: () => undefined } as unknown as Pick<PersonalityRegistry, 'get'>,
      enabled: async () => true,
      // biome-ignore lint/suspicious/noExplicitAny: never called
      statusOf: (() => ({ sentence: '', verb: null })) as any,
      actor: 'cli',
    });
    expect(await port.resume('m1')).toMatchObject({ ok: false, code: 'owner_surface_required' });
    expect(await port.undo('a1')).toMatchObject({ ok: false, code: 'owner_surface_required' });
    expect(transition).not.toHaveBeenCalled();
    expect(undoAction).not.toHaveBeenCalled();
  });
});

describe('missions client port answer', () => {
  it('refuses an option number with owner_surface_required and never reaches the runtime', async () => {
    const { port, answerQuestion } = build();
    const r = await port.answer('q1', 0);
    expect(r).toMatchObject({ ok: false, code: 'owner_surface_required' });
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it('lets skip through', async () => {
    const { port, answerQuestion } = build();
    const r = await port.answer('q1', 'skip');
    expect(r).toMatchObject({ ok: true });
    expect(answerQuestion).toHaveBeenCalledTimes(1);
  });
});
