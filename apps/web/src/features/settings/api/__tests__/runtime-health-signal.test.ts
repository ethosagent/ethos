// plan actionable-failures §4.9: which chat events say the runtime may have changed, so the health
// strip refetches (after an in-chat Fix, or when an exec tool fails) instead of waiting for focus.
import { describe, expect, it } from 'vitest';
import { isRuntimeHealthSignal } from '../execution';

const end = (toolName: string, ok: boolean) => ({ type: 'tool_end', toolName, ok });

describe('isRuntimeHealthSignal', () => {
  it('apply_remedy always signals, ok or not', () => {
    expect(isRuntimeHealthSignal(end('apply_remedy', true))).toBe(true);
    expect(isRuntimeHealthSignal(end('apply_remedy', false))).toBe(true);
  });

  it('a failed exec tool signals', () => {
    for (const t of [
      'terminal',
      'run_code',
      'run_tests',
      'lint',
      'process_start',
      'process_wait',
    ]) {
      expect(isRuntimeHealthSignal(end(t, false))).toBe(true);
    }
  });

  it('a successful exec tool, a failed non-exec tool and other events do not', () => {
    expect(isRuntimeHealthSignal(end('terminal', true))).toBe(false);
    expect(isRuntimeHealthSignal(end('read_file', false))).toBe(false);
    expect(isRuntimeHealthSignal({ type: 'text_delta' })).toBe(false);
  });
});
