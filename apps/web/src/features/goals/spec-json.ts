import { VerifierSpecSchema, type VerifierSpecWire } from '@ethosagent/web-contracts';

/**
 * JSON text -> `VerifierSpecWire`, with the messages the checks editor (CheckApproval) shows. This is the
 * wire shape only; the server validates the spec again (`checkCreatorSpec` / `validateCheckSpec`).
 * Pinned by __tests__/spec-json.test.ts.
 */
export function parseSpecJson(
  text: string,
): { ok: true; spec: VerifierSpecWire } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const parsed = VerifierSpecSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: `Not a valid spec: ${first?.path.join('.') || '(spec)'}: ${first?.message}`,
    };
  }
  return { ok: true, spec: parsed.data };
}

export interface VerifierInput {
  verifierSpec?: VerifierSpecWire;
  verify?: false;
}

/**
 * What the create form's verifier fields send, or why it must not submit. Contradictory input is refused,
 * never dropped (the server refuses the same combinations: `checkCreatorSpec`).
 */
export function resolveVerifierInput(i: {
  specJson: string;
  skipVerify: boolean;
  hasCriteria: boolean;
}): { ok: true; value: VerifierInput } | { ok: false; error: string } {
  const text = i.specJson.trim();
  if (text === '') return { ok: true, value: i.skipVerify ? { verify: false } : {} };
  if (i.hasCriteria) {
    return { ok: false, error: 'Use either the criteria above or verifier checks, not both.' };
  }
  if (i.skipVerify) {
    return { ok: false, error: 'Skip verification and verifier checks cannot be combined.' };
  }
  const parsed = parseSpecJson(text);
  return parsed.ok ? { ok: true, value: { verifierSpec: parsed.spec } } : parsed;
}
