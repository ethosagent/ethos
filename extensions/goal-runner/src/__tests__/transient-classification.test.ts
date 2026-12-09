import { describe, expect, it } from 'vitest';
import { isTransientError } from '../run-support';

describe('isTransientError: Responses API mid-stream failures', () => {
  it.each([
    'Codex Responses API stream error: no detail',
    'Codex Responses API stream error: Something went wrong',
    'Codex Responses API stream error (server_error): An error occurred',
    'Codex Responses API response failed (server_error): no detail',
    'Codex Responses API response failed (internal_error): no detail',
    'Codex Responses API response failed (internal): no detail',
    'Codex Responses API stream error (unavailable): try later',
    'Codex Responses API response failed: no detail',
  ])('retries %s', (msg) => {
    expect(isTransientError(msg, 'llm_error')).toBe(true);
  });

  it.each([
    'Codex Responses API stream error (invalid_request_error): bad input',
    'Codex Responses API response failed (context_length_exceeded): too long',
    'Codex Responses API response failed (invalid_prompt): rejected',
    'Codex Responses API response failed (insufficient_quota): quota',
    'Codex Responses API stream error (content_policy_violation): blocked',
    'Codex Responses API stream error (authentication_error): bad key',
    'Codex Responses API response incomplete (max_output_tokens): cut off',
  ])('does not retry %s', (msg) => {
    expect(isTransientError(msg, 'llm_error')).toBe(false);
  });

  it('a client code wins over transient-looking words in its detail', () => {
    expect(
      isTransientError(
        'Codex Responses API stream error (invalid_request_error): upstream timeout header',
        'llm_error',
      ),
    ).toBe(false);
  });

  it('retries a cut-off stream that ended without response.completed', () => {
    expect(
      isTransientError(
        'Codex Responses API stream ended without response.completed — the response was cut off',
        'llm_error',
      ),
    ).toBe(true);
  });

  it.each(['context_overflow', 'invalid_request', 'tool_error', ''])(
    'a stream-error message under code %j is not retried through the stream path',
    (code) => {
      expect(isTransientError('Codex Responses API stream error: no detail', code)).toBe(false);
      expect(isTransientError('stream ended without response.completed', code)).toBe(false);
    },
  );

  it('a non-llm_error code still falls through to the existing regex logic', () => {
    expect(isTransientError('slow down', 'rate_limit')).toBe(true);
  });

  it('keeps existing rate-limit behaviour and never retries aborts', () => {
    expect(
      isTransientError('Codex Responses API stream error (rate_limit_exceeded): slow', 'llm_error'),
    ).toBe(true);
    expect(isTransientError('Codex Responses API stream error: no detail', 'aborted')).toBe(false);
  });
});
