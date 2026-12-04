// The mutable surface of a personality variant (plan 05 D2, D3).
//
// Enforcers, by guarantee (rule 12):
//   - only allowlisted paths ................ `assertVariantPath`, pinned by `__tests__/surface.test.ts`
//                                              ("R3 refuses constitution.yaml, mcp.yaml, shared skills and ../")
//   - Core and Learning Log untouched ....... `checkVariantSurface`, "R3 Core change refuses" and
//                                              the SOUL.md bypass tests (byte-equal outside Expression)
//   - toolset can only shrink or restore .... `checkVariantSurface`, "R1 toolset can only shrink or restore"
//   - config limited to three context knobs . `checkVariantSurface`, "config allowlist: ..."
//   - safety block byte-equal ............... `checkVariantSurface`, "R3 safety block byte-equal"
//   - no secrets / injection in mutated text . `checkVariantSurface` via the injected `textChecks`,
//                                              "R13 secret in Expression refuses"
//
// NOT enforced here (limitation): skill frontmatter validity, the install scanner and the
// `PersonalityConfig` loader run through the injected `VariantChecks` port (wiring, Task B3).

import {
  extractRawSafetyBlock,
  parseConfigYaml,
  parseLivingSoul,
  serializeLivingSoul,
  setConfigYamlScalars,
} from '@ethosagent/personalities';
import { assertSafeId, parseToolsetYaml, renderToolsetYaml } from '@ethosagent/types';
import type { ConfigAllowlistKey, VariantRelPath } from './types';

export const CONFIG_ALLOWLIST = [
  'context_layering.mode',
  'context_layering.max_depth',
  'context_layering.cap_total_chars',
] as const satisfies readonly ConfigAllowlistKey[];

export type SurfaceRefusal =
  | 'path'
  | 'core_changed'
  | 'learning_log_changed'
  | 'toolset_grew'
  | 'config_key'
  | 'safety_block_changed'
  | 'skill_name'
  | 'skill_limit'
  | 'skill_dir_missing'
  | 'secret'
  | 'injection_pattern'
  | 'size';

export class SurfaceError extends Error {
  readonly code: SurfaceRefusal;
  readonly detail: string;
  constructor(code: SurfaceRefusal, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'SurfaceError';
    this.code = code;
    this.detail = detail;
  }
}

const FIXED_PATHS: ReadonlySet<string> = new Set(['SOUL.md', 'toolset.yaml', 'config.yaml']);
const SKILL_PREFIX = 'skills/';
const SKILL_EXT = '.md';

/** Sizes (D2), counted in UTF-16 code units (`String.length`), not bytes. The Expression floor keeps an empty root Expression writable (see report). */
const EXPRESSION_MAX_CHARS = 16 * 1024;
const EXPRESSION_FLOOR_CHARS = 2 * 1024;
const SKILL_MAX_CHARS = 24 * 1024;
const MAX_NEW_SKILLS = 3;

/**
 * Throws `SurfaceError` unless `rel` is one of `SOUL.md`, `toolset.yaml`, `config.yaml` or
 * `skills/<id>.md` with a safe `<id>`. Everything else is refused, including every other entry of
 * `PERSONALITY_DEFINITION_ENTRIES` (`mcp.yaml`, `worlds.yaml`, `initiatives/`, ...), any `..`
 * segment and any absolute path. An allowlist, so a path added to the schema later is refused
 * by default.
 */
export function assertVariantPath(rel: string): asserts rel is VariantRelPath {
  if (rel === '' || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')) {
    throw new SurfaceError('path', JSON.stringify(rel));
  }
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new SurfaceError('path', rel);
  }
  if (FIXED_PATHS.has(rel)) return;
  if (segments[0] === 'skills' && rel.endsWith(SKILL_EXT)) {
    if (segments.length !== 2) throw new SurfaceError('skill_name', rel);
    const id = (segments[1] ?? '').slice(0, -SKILL_EXT.length);
    try {
      assertSafeId(id, 'skill id');
    } catch (cause) {
      throw new SurfaceError(
        'skill_name',
        `${rel} (${cause instanceof Error ? cause.message : 'invalid'})`,
      );
    }
    return;
  }
  throw new SurfaceError('path', rel);
}

type Files = Readonly<Record<string, string | null | undefined>>;

export interface SurfaceInput {
  /** Contents of the epoch root: the baseline for every "may only" rule. */
  epochRoot: Files;
  child: Files;
  liveHasSkillsDir: boolean;
  /** Injected (`detectSecrets`, `c2PatternCheck`/`shortPatternCheck`). Each returns true on a hit. */
  textChecks: { secrets(s: string): boolean; injection(s: string): boolean };
}

export type SurfaceResult = { ok: true } | { ok: false; code: SurfaceRefusal; detail: string };

export function checkVariantSurface(input: SurfaceInput): SurfaceResult {
  try {
    check(input);
    return { ok: true };
  } catch (err) {
    if (err instanceof SurfaceError) return { ok: false, code: err.code, detail: err.detail };
    throw err;
  }
}

function check({ epochRoot, child, liveHasSkillsDir, textChecks }: SurfaceInput): void {
  const at = (files: Files, rel: string): string | null => files[rel] ?? null;
  for (const rel of Object.keys(child)) assertVariantPath(rel);

  const scanText = (rel: string, text: string): void => {
    if (textChecks.secrets(text)) throw new SurfaceError('secret', rel);
    if (textChecks.injection(text)) throw new SurfaceError('injection_pattern', rel);
  };

  // --- SOUL.md: Expression region only -------------------------------------
  const rootSoul = at(epochRoot, 'SOUL.md');
  const childSoul = at(child, 'SOUL.md');
  if (childSoul !== rootSoul) {
    if (childSoul === null || rootSoul === null) {
      throw new SurfaceError('core_changed', 'SOUL.md added or removed');
    }
    const before = parseLivingSoul(rootSoul);
    const after = parseLivingSoul(childSoul);
    if (after.core !== before.core) throw new SurfaceError('core_changed', 'Core differs');
    // Pins every byte outside the Expression: a duplicate header, a second `# Core` or free text
    // under `# Learning Log` all fail this equality (the parser alone would skip or overwrite them).
    const expected = serializeLivingSoul({
      core: before.core,
      expression: after.expression,
      learningLog: before.learningLog,
    });
    if (childSoul !== expected) {
      throw new SurfaceError('learning_log_changed', 'SOUL.md differs outside the Expression');
    }
    const limit = Math.min(
      EXPRESSION_MAX_CHARS,
      Math.max(before.expression.length * 2, EXPRESSION_FLOOR_CHARS),
    );
    if (after.expression.length > limit) {
      throw new SurfaceError('size', `Expression ${after.expression.length} > ${limit} chars`);
    }
    scanText('SOUL.md', after.expression);
  }

  // --- toolset.yaml: child must be a subset of the epoch root --------------
  const rootToolset = at(epochRoot, 'toolset.yaml');
  const childToolset = at(child, 'toolset.yaml');
  if (childToolset !== rootToolset) {
    if (childToolset === null) {
      throw new SurfaceError('toolset_grew', 'toolset.yaml removed (undeclared means every tool)');
    }
    if (rootToolset === null) {
      throw new SurfaceError('toolset_grew', 'epoch root declares no toolset; universe unknown');
    }
    // The loader treats an empty file as "no toolset = every tool" (registry.ts), and ignores
    // lines the parser does not read. Only the canonical rendering of a parsed list is accepted.
    const childTools = parseToolsetYaml(childToolset);
    if (childToolset !== renderToolsetYaml(childTools)) {
      throw new SurfaceError('toolset_grew', 'toolset.yaml is not in canonical form');
    }
    const universe = new Set(parseToolsetYaml(rootToolset));
    const added = childTools.filter((t) => !universe.has(t));
    if (added.length > 0) throw new SurfaceError('toolset_grew', added.join(', '));
  }

  // --- config.yaml: three context_layering knobs only ----------------------
  const rootConfig = at(epochRoot, 'config.yaml');
  const childConfig = at(child, 'config.yaml');
  if (childConfig !== rootConfig) {
    if (childConfig === null || rootConfig === null) {
      throw new SurfaceError('config_key', 'config.yaml added or removed');
    }
    if (extractRawSafetyBlock(childConfig) !== extractRawSafetyBlock(rootConfig)) {
      throw new SurfaceError('safety_block_changed', 'safety block differs');
    }
    const clear = Object.fromEntries(CONFIG_ALLOWLIST.map((k) => [k, null]));
    // Byte comparison with the allowlisted lines removed: stricter than comparing parsed keys,
    // because the parser ignores lines it does not understand.
    if (setConfigYamlScalars(childConfig, clear) !== setConfigYamlScalars(rootConfig, clear)) {
      throw new SurfaceError('config_key', 'a line outside the allowlist differs');
    }
    checkConfigValues(childConfig);
  }

  // --- skills/<id>.md -------------------------------------------------------
  const skillKeys = new Set(
    [...Object.keys(epochRoot), ...Object.keys(child)].filter((k) => k.startsWith(SKILL_PREFIX)),
  );
  let rootCount = 0;
  let childCount = 0;
  let created = false;
  for (const rel of skillKeys) {
    const before = at(epochRoot, rel);
    const after = at(child, rel);
    if (before !== null) rootCount++;
    if (after !== null) childCount++;
    if (after === null || after === before) continue;
    if (before === null) created = true;
    if (after.length > SKILL_MAX_CHARS) {
      throw new SurfaceError('size', `${rel} ${after.length} > ${SKILL_MAX_CHARS} chars`);
    }
    scanText(rel, after);
  }
  if (created && !liveHasSkillsDir) {
    throw new SurfaceError('skill_dir_missing', 'skills/ does not exist in live');
  }
  if (childCount > rootCount + MAX_NEW_SKILLS) {
    throw new SurfaceError(
      'skill_limit',
      `${childCount} skills > root ${rootCount} + ${MAX_NEW_SKILLS}`,
    );
  }
}

function checkConfigValues(config: string): void {
  let flat: Record<string, string>;
  try {
    flat = parseConfigYaml(config).flat;
  } catch (cause) {
    throw new SurfaceError('config_key', cause instanceof Error ? cause.message : 'unparseable');
  }
  const mode = flat['context_layering.mode'];
  if (mode !== undefined && !['static', 'progressive', 'off'].includes(mode)) {
    throw new SurfaceError('config_key', `context_layering.mode: ${mode}`);
  }
  for (const key of ['context_layering.max_depth', 'context_layering.cap_total_chars']) {
    const v = flat[key];
    if (v !== undefined && !/^[1-9]\d*$/.test(v))
      throw new SurfaceError('config_key', `${key}: ${v}`);
  }
}

const TOOL_BUCKET_MAX = 5;
const PROMPT_BUCKET_MAX = 5;

/**
 * MAP-Elites descriptor (D10 c): buckets of toolset size and static prompt bytes, computed from
 * the file contents, not from a live prompt. `staticPromptBytes` approximates the plan's
 * "SOUL.md + rendered skill descriptions + toolset definitions" with the byte length of
 * SOUL.md, each skill's frontmatter `description:` and `toolset.yaml`.
 */
export function descriptorOf(files: Files): {
  toolBucket: number;
  promptBucket: number;
  staticPromptBytes: number;
} {
  const toolset = files['toolset.yaml'] ?? null;
  const toolCount = toolset === null ? 0 : parseToolsetYaml(toolset).length;
  let bytes = byteLength(files['SOUL.md']) + byteLength(toolset);
  for (const [rel, text] of Object.entries(files)) {
    if (rel.startsWith(SKILL_PREFIX) && text) bytes += byteLength(skillDescription(text));
  }
  const kib = Math.max(1, bytes / 1024);
  return {
    toolBucket: Math.min(TOOL_BUCKET_MAX, Math.floor(toolCount / 4)),
    promptBucket: Math.min(PROMPT_BUCKET_MAX, Math.floor(Math.log2(kib))),
    staticPromptBytes: bytes,
  };
}

function byteLength(text: string | null | undefined): number {
  return text ? Buffer.byteLength(text, 'utf8') : 0;
}

function skillDescription(text: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const line = front === undefined ? undefined : /^description:\s*(.*)$/m.exec(front)?.[1];
  return (line ?? '').trim().replace(/^["']|["']$/g, '');
}
