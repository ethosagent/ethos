// Manifest canonicalisation, content addressing and the pure op applier (plan 05 D1, D4).
// No I/O: every function maps strings to strings.

import { createHash } from 'node:crypto';
import {
  parseLivingSoul,
  serializeLivingSoul,
  setConfigYamlScalars,
} from '@ethosagent/personalities';
import { parseToolsetYaml, renderToolsetYaml } from '@ethosagent/types';
import { assertVariantPath } from './surface';
import type { MutationOp, VariantManifest } from './types';

/** A manifest key, or a file content map key. Same shape either way. */
type FileMap = Readonly<Record<string, string | null | undefined>>;

/** Must stay byte-identical to learning-inbox's `sha256Hex` (extensions/learning-inbox/src/store.ts): promotion compares the two. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Sorted-key JSON of `{ personalityId, files }`. Stable under key order. Null entries are
 * omitted: a missing key and `null` both mean "file absent" (`manifestDiff` agrees), so they
 * must hash the same.
 */
export function canonicalManifest(manifest: VariantManifest): string {
  const files: Record<string, string> = {};
  for (const key of Object.keys(manifest.files).sort()) {
    const value = (manifest.files as FileMap)[key];
    if (value !== null && value !== undefined) files[key] = value;
  }
  return JSON.stringify({ personalityId: manifest.personalityId, files });
}

/** `variantId = sha256(canonicalJson(manifest))` (D1). */
export function variantIdOf(manifest: VariantManifest): string {
  return sha256Hex(canonicalManifest(manifest));
}

/** Changed relPaths between two manifests, sorted. A missing key and `null` are the same. */
export function manifestDiff(a: VariantManifest, b: VariantManifest): string[] {
  const left = a.files as FileMap;
  const right = b.files as FileMap;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((k) => (left[k] ?? null) !== (right[k] ?? null)).sort();
}

/** An op that cannot be applied to this parent (hallucinated tool, missing skill...). */
export class VariantOpError extends Error {
  readonly code: 'missing_file' | 'tool_not_listed' | 'skill_exists' | 'skill_missing';
  constructor(code: VariantOpError['code'], detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'VariantOpError';
    this.code = code;
  }
}

/**
 * Apply one op to a parent's file contents (relPath → text, null = absent) and return the
 * child's. Pure: the input is not mutated. This only builds bytes; whether the result is
 * allowed (toolset subset, allowlisted config keys, size, secrets) is `checkVariantSurface`.
 */
export function applyOp(
  parentFiles: Readonly<Record<string, string | null>>,
  op: MutationOp,
): Record<string, string | null> {
  const child: Record<string, string | null> = { ...parentFiles };
  switch (op.kind) {
    case 'expression.rewrite': {
      const soul = requireFile(parentFiles, 'SOUL.md');
      const parsed = parseLivingSoul(soul);
      child['SOUL.md'] = serializeLivingSoul({
        core: parsed.core,
        expression: op.text,
        learningLog: parsed.learningLog,
      });
      return child;
    }
    case 'toolset.remove': {
      const tools = parseToolsetYaml(requireFile(parentFiles, 'toolset.yaml'));
      for (const t of op.tools) {
        if (!tools.includes(t)) throw new VariantOpError('tool_not_listed', t);
      }
      child['toolset.yaml'] = renderToolsetYaml(tools.filter((t) => !op.tools.includes(t)));
      return child;
    }
    case 'toolset.restore': {
      const tools = parseToolsetYaml(requireFile(parentFiles, 'toolset.yaml'));
      const next = [...tools];
      for (const t of op.tools) if (!next.includes(t)) next.push(t);
      child['toolset.yaml'] = renderToolsetYaml(next);
      return child;
    }
    case 'skill.rewrite': {
      assertVariantPath(op.file);
      if ((parentFiles[op.file] ?? null) === null)
        throw new VariantOpError('skill_missing', op.file);
      child[op.file] = op.content;
      return child;
    }
    case 'skill.create': {
      assertVariantPath(op.file);
      if ((parentFiles[op.file] ?? null) !== null)
        throw new VariantOpError('skill_exists', op.file);
      child[op.file] = op.content;
      return child;
    }
    case 'skill.remove': {
      assertVariantPath(op.file);
      if ((parentFiles[op.file] ?? null) === null)
        throw new VariantOpError('skill_missing', op.file);
      child[op.file] = null;
      return child;
    }
    case 'config.set': {
      child['config.yaml'] = setConfigYamlScalars(requireFile(parentFiles, 'config.yaml'), {
        [op.key]: op.value,
      });
      return child;
    }
    default:
      return assertNever(op);
  }
}

function requireFile(files: Readonly<Record<string, string | null>>, rel: string): string {
  const text = files[rel];
  if (text === undefined || text === null) throw new VariantOpError('missing_file', rel);
  return text;
}

/** Exhaustiveness guard for a closed union; the message names no value (it may carry a secret). */
export function assertNever(value: never): never {
  throw new Error(`unreachable: unhandled ${typeof value} case`);
}
