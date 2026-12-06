import { CHARTER_CONTROLS, type CharterControl } from './controls';

// The charter editor's state is one string per control (what the person typed). `buildCharterYaml`
// turns it into the document the server validates. The output is JSON text, which is valid YAML,
// so the server's parser reads it as it does a hand-written file.
// Limitation: saving from the editor rewrites the file, so YAML comments in a hand-edited charter
// are not kept. Pinned by `missions-charter-form.test.ts`.

export type CharterDraft = Record<string, string>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function getPath(doc: Record<string, unknown>, key: string): unknown {
  let at: unknown = doc;
  for (const part of key.split('.')) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = Reflect.get(at, part);
  }
  return at;
}

function setPath(doc: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  let at = doc;
  for (const part of parts.slice(0, -1)) {
    const next = at[part];
    if (isRecord(next)) {
      at = next;
    } else {
      const made: Record<string, unknown> = {};
      at[part] = made;
      at = made;
    }
  }
  at[parts[parts.length - 1] as string] = value;
}

/** A new mission starts at the safest choices: plans only, asks you. */
export const NEW_CHARTER_DRAFT: CharterDraft = { level: '0', mode: 'standard' };

/** The draft for a saved charter (`missions.get` `charter`); a missing charter is a new one. */
export function draftFromCharter(charter: Record<string, unknown> | null): CharterDraft {
  if (charter === null) return { ...NEW_CHARTER_DRAFT };
  const draft: CharterDraft = {};
  for (const control of CHARTER_CONTROLS) {
    const value = getPath(charter, control.key);
    if (value === undefined || value === null) continue;
    draft[control.key] = control.kind === 'json' ? JSON.stringify(value) : String(value);
  }
  return draft;
}

export type BuiltCharter = { ok: true; yaml: string } | { ok: false; key: string; error: string };

function parseValue(
  control: CharterControl,
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  if (control.kind === 'json') {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  }
  if (control.kind === 'number' || control.kind === 'level') {
    const n = Number(text);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  return { ok: true, value: text };
}

/** Empty controls are left out; the server's check says which required ones are missing. */
export function buildCharterYaml(draft: CharterDraft): BuiltCharter {
  const doc: Record<string, unknown> = { grant: {} };
  for (const control of CHARTER_CONTROLS) {
    const text = (draft[control.key] ?? '').trim();
    if (text === '') continue;
    const made = parseValue(control, text);
    if (!made.ok) {
      const what =
        control.kind === 'json' ? 'is not valid JSON or YAML flow text' : 'is not a number';
      return { ok: false, key: control.key, error: `${control.label} ${what}.` };
    }
    setPath(doc, control.key, made.value);
  }
  return { ok: true, yaml: `${JSON.stringify(doc, null, 2)}\n` };
}
