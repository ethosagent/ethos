import {
  CreatorSpecSchema,
  type CreatorSpecWire,
  VerifierSpecSchema,
  type VerifierSpecWire,
} from '@ethosagent/web-contracts';
import type { z } from 'zod';

function parseWith<S extends z.ZodType>(
  schema: S,
  text: string,
): { ok: true; spec: z.infer<S> } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: `Not a valid spec: ${first?.path.join('.') || '(spec)'}: ${first?.message}`,
    };
  }
  return { ok: true, spec: parsed.data };
}

/**
 * JSON text -> `VerifierSpecWire`, with the messages the checks editor (CheckApproval) shows. This is the
 * wire shape only; the server validates the spec again (`checkCreatorSpec` / `validateCheckSpec`).
 * Pinned by __tests__/spec-json.test.ts.
 */
export function parseSpecJson(
  text: string,
): { ok: true; spec: VerifierSpecWire } | { ok: false; error: string } {
  return parseWith(VerifierSpecSchema, text);
}

/**
 * The same for the create form, which takes the shape `ethos goals create --checks` and `goal_create` take:
 * `version` and `threshold` may be left out and the server fills them (`CreatorSpecSchema`).
 */
export function parseCreatorSpecJson(
  text: string,
): { ok: true; spec: CreatorSpecWire } | { ok: false; error: string } {
  return parseWith(CreatorSpecSchema, text);
}

export interface VerifierInput {
  verifierSpec?: CreatorSpecWire;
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
  const parsed = parseCreatorSpecJson(text);
  return parsed.ok ? { ok: true, value: { verifierSpec: parsed.spec } } : parsed;
}
