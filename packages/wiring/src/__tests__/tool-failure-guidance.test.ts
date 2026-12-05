// Plan actionable-failures §4.5 / L1.6: fixed guidance on how to treat tool failures,
// registered for every personality (even one with no exec tools).
import { describe, expect, it } from 'vitest';
import { TOOL_FAILURE_GUIDANCE, toolFailureGuidanceInjector } from '../tool-failure-guidance';

describe('toolFailureGuidanceInjector', () => {
  it('has the fixed id and priority', () => {
    const inj = toolFailureGuidanceInjector();
    expect(inj.id).toBe('tool-failure-guidance');
    expect(inj.priority).toBe(30);
  });

  it('tells the model to relay the Fix line word for word and not to add other causes', async () => {
    const out = await toolFailureGuidanceInjector().inject({ personalityId: 'p' } as never);
    const text = out?.content ?? '';
    expect(text).toContain('[ethos remedy');
    expect(text).toMatch(/Fix line.*word for word/s);
    expect(text).toMatch(/Do not add other causes/);
  });

  it('with no remedy block: scopes "cause not known yet" to Ethos, its runtime or its sandbox', async () => {
    const text =
      (await toolFailureGuidanceInjector().inject({ personalityId: 'p' } as never))?.content ?? '';
    expect(text).toMatch(/fails because Ethos, its runtime or its sandbox/);
    expect(text).toMatch(/could not start|not available/);
    expect(text).toContain('not known yet');
    expect(text).toContain('`diagnose`');
    expect(text).toMatch(/Do not guess/);
    expect(text).toMatch(/own terminal/);
  });

  it("leaves a tool's own input errors and missing files out of the unknown-cause rule", async () => {
    const text =
      (await toolFailureGuidanceInjector().inject({ personalityId: 'p' } as never))?.content ?? '';
    expect(text).toMatch(/invalid arguments|missing file|input error/);
    expect(text).toMatch(/ordinary tool error/);
  });

  it("says a command's own non-zero exit is its result, not a runtime failure", async () => {
    const text =
      (await toolFailureGuidanceInjector().inject({ personalityId: 'p' } as never))?.content ?? '';
    expect(text).toMatch(/non-zero exit/);
  });

  it('is byte-identical across calls and personalities, and also with no personality', async () => {
    const inj = toolFailureGuidanceInjector();
    const a = await inj.inject({ personalityId: 'a' } as never);
    const b = await inj.inject({ personalityId: 'b' } as never);
    const c = await inj.inject({} as never);
    expect(a?.content).toBe(TOOL_FAILURE_GUIDANCE);
    expect(b?.content).toBe(a?.content);
    expect(c?.content).toBe(a?.content);
    expect(await inj.shouldInject?.({} as never)).toBe(true);
  });
});
