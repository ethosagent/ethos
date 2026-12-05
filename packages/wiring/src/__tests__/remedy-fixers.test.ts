// plan actionable-failures §4.8 / Phase 3 — `REMEDY_FIXERS`: the commands `apply_remedy` can run are
// REBUILT FROM CONFIG, never taken from the model, the client or the remedy text.
import { describe, expect, it, vi } from 'vitest';
import { describeRemedyFix, planRemedyFix, REMEDY_FIXERS } from '../remedy-fixers';

const REF = `node@sha256:${'a'.repeat(64)}`;
const io = () => ({ signal: new AbortController().signal, onProgress: vi.fn() });

describe('REMEDY_FIXERS', () => {
  it('v1 has exactly one fixer: DOCKER_IMAGE_NOT_PULLED', () => {
    expect(Object.keys(REMEDY_FIXERS)).toEqual(['DOCKER_IMAGE_NOT_PULLED']);
  });

  it('pulls the CONFIG ref, whatever the caller passes as the id string', async () => {
    const pullImage = vi.fn(async () => ({ ok: true, output: 'pulled' }));
    const plan = planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { dockerImage: REF, pullImage });
    if (!plan.ok) throw new Error('expected a plan');
    expect(plan.plan.command).toBe(`docker pull ${REF}`);
    const i = io();
    await plan.plan.run(i);
    expect(pullImage).toHaveBeenCalledWith(REF, i);
  });

  it('refuses an unpinned config ref and never pulls', () => {
    const pullImage = vi.fn(async () => ({ ok: true, output: '' }));
    const r = planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { dockerImage: 'node:22', pullImage });
    expect(r.ok).toBe(false);
    expect(pullImage).not.toHaveBeenCalled();
  });

  it.each([
    '--help',
    `-v node@sha256:${'a'.repeat(64)}`,
    ` node@sha256:${'a'.repeat(64)}`,
    'node@sha256:abc123',
    `node @sha256:${'a'.repeat(64)}`,
    `node@sha256:${'a'.repeat(64)}\n--privileged`,
  ])('refuses a config ref outside the digest-pinned grammar: %j', (ref) => {
    const pullImage = vi.fn(async () => ({ ok: true, output: '' }));
    expect(planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { dockerImage: ref, pullImage }).ok).toBe(
      false,
    );
    expect(describeRemedyFix('DOCKER_IMAGE_NOT_PULLED', ref)).toBeNull();
    expect(pullImage).not.toHaveBeenCalled();
  });

  it('the success message names the CONFIGURED image and does not promise the next command works', async () => {
    const pullImage = vi.fn(async () => ({ ok: true, output: 'ok' }));
    const r = planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { dockerImage: REF, pullImage });
    if (!r.ok) throw new Error('expected a plan');
    const msg = await r.plan.run(io());
    expect(msg).toContain(`the configured sandbox image ${REF}`);
    expect(msg).not.toMatch(/next .*can run/i);
  });

  it('refuses when no image is configured', () => {
    const r = planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { pullImage: vi.fn() });
    expect(r.ok).toBe(false);
  });

  it.each(['NOPE', '', 'constructor', '__proto__', 'toString'])('refuses unknown id %j', (id) => {
    const pullImage = vi.fn();
    const r = planRemedyFix(id, { dockerImage: REF, pullImage });
    expect(r.ok).toBe(false);
    expect(pullImage).not.toHaveBeenCalled();
  });

  it('reports a failed pull as a thrown error carrying the output', async () => {
    const pullImage = vi.fn(async () => ({ ok: false, output: 'denied: nope' }));
    const r = planRemedyFix('DOCKER_IMAGE_NOT_PULLED', { dockerImage: REF, pullImage });
    if (!r.ok) throw new Error('expected a plan');
    await expect(r.plan.run(io())).rejects.toThrow(/denied: nope/);
  });

  it('describeRemedyFix gives the approval modal the same command the fixer runs', () => {
    expect(describeRemedyFix('DOCKER_IMAGE_NOT_PULLED', REF)).toEqual({
      summary: expect.stringContaining('host'),
      command: `docker pull ${REF}`,
    });
    expect(describeRemedyFix('DOCKER_IMAGE_NOT_PULLED', 'node:22')).toBeNull();
    expect(describeRemedyFix('NOPE', REF)).toBeNull();
  });
});
