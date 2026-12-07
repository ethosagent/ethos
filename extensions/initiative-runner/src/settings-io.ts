import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateInitiatives } from '@ethosagent/constitution';
import { sensitiveDenyPaths } from '@ethosagent/storage-fs';
import type { Constitution, Storage } from '@ethosagent/types';
import { isMap, isNode, isScalar, parse, parseDocument, stringify, visit } from 'yaml';
import { z } from 'zod';
import { type InitiativeSettings, InitiativeSettingsSchema } from './config-schema';
import { checkSources } from './sources';

// Pure helpers for the web-api `InitiativesService`, the only writer of `settings.yaml` and the
// constitution `initiatives` block. They read and write nothing; the service owns the Storage
// calls. Pinned by __tests__/settings-io.test.ts and apps/web-api/src/__tests__/routes/initiatives-rpc.test.ts.

type Block = NonNullable<Constitution['initiatives']>;
/** The constitution blocks this splice writer owns: one top-level key each. */
type BlockKey = 'initiatives' | 'missions';

export function initiativeSettingsPath(dataDir: string, personalityId: string): string {
  return join(dataDir, 'personalities', personalityId, 'initiatives', 'settings.yaml');
}

/** The L8 settings validator: strict, so `allowWrites` and friends fail. */
export function validateInitiativeSettings(
  raw: unknown,
): { ok: true; settings: InitiativeSettings } | { ok: false; error: string } {
  const r = InitiativeSettingsSchema.safeParse(raw);
  return r.success
    ? { ok: true, settings: r.data }
    : {
        ok: false,
        error: r.error.issues
          .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
          .join('; '),
      };
}

/** Lower `dailyBudgetUsd` to the smaller operator ceiling. 0 means "not set" and is left alone. */
export function clampInitiativeSettings(
  settings: InitiativeSettings,
  ceilings: Constitution['initiatives'],
): { settings: InitiativeSettings; clamps: string[] } {
  const caps = [ceilings?.maxUsdPerDayPerPersonality, ceilings?.maxUsdPerDay].filter(
    (c): c is number => c !== undefined,
  );
  const cap = caps.length > 0 ? Math.min(...caps) : undefined;
  if (cap === undefined || settings.dailyBudgetUsd <= cap) return { settings, clamps: [] };
  return {
    settings: { ...settings, dailyBudgetUsd: cap },
    clamps: [`dailyBudgetUsd ${settings.dailyBudgetUsd} → ${cap} (operator ceiling)`],
  };
}

export function renderInitiativeSettings(settings: InitiativeSettings): string {
  return stringify(settings);
}

/**
 * The constitution `initiatives` validator (extensions/constitution validateInitiatives: unknown
 * key, types) plus the root check: every `readableRoots` entry must pass `checkSources` against
 * the same blocked paths (`sensitiveDenyPaths`, which covers `~/.ssh`) an initiative source does.
 */
export function validateConstitutionInitiatives(
  raw: unknown,
  dataDir: string,
): { ok: true; block: Block } | { ok: false; error: string } {
  const block = validateInitiatives(raw);
  if ('error' in block) return { ok: false, error: block.error };
  const blocked = sensitiveDenyPaths([dataDir]);
  for (const root of block.readableRoots ?? []) {
    const r = checkSources([{ repo: root }], { readableRoots: [root], blocked });
    if (!r.ok) return { ok: false, error: `readableRoots refuses ${root}: ${r.error}` };
  }
  return { ok: true, block };
}

/**
 * Replace only the `initiatives` block of constitution.yaml, by splicing the new block over the
 * old one's source range (or appending it). Every other byte, comment and blank line stays as
 * written: re-serialising the whole document would re-space comments and re-pad flow lists. A
 * document that does not parse, or whose top level is not a block mapping, is refused. Pinned
 * by __tests__/settings-io.test.ts and the 'constitution save keeps other blocks' RPC test.
 */
export function renderConstitutionWithInitiatives(
  raw: string | null,
  block: Block,
): { ok: true; text: string } | { ok: false; error: string } {
  return renderConstitutionWithBlock(raw, 'initiatives', block);
}

/**
 * The same splice for one named top-level block (`initiatives`, or `missions` for Settings →
 * Missions): every other byte of constitution.yaml stays as written, and a splice that would change
 * another top-level key is refused. Pinned by __tests__/settings-io.test.ts.
 */
export function renderConstitutionWithBlock(
  raw: string | null,
  key: BlockKey,
  block: object,
): { ok: true; text: string } | { ok: false; error: string } {
  const source = raw ?? '';
  const doc = parseDocument(source);
  if (doc.errors.length > 0) {
    return { ok: false, error: `constitution.yaml is not valid YAML: ${doc.errors[0]?.message}` };
  }
  const added = stringify({ [key]: block }).trimEnd();
  if (doc.contents === null)
    return {
      ok: true,
      text: `${source}${source === '' || source.endsWith('\n') ? '' : '\n'}${added}\n`,
    };
  if (!isMap(doc.contents) || doc.contents.flow === true) {
    return { ok: false, error: 'constitution must be a YAML block mapping' };
  }
  const pair = doc.contents.items.find((p) => isScalar(p.key) && p.key.value === key);
  const start = isScalar(pair?.key) ? pair.key.range?.[0] : undefined;
  const end = isNode(pair?.value) ? pair.value.range?.[1] : undefined;
  if (pair === undefined) {
    return { ok: true, text: `${source}${source.endsWith('\n') ? '' : '\n'}${added}\n` };
  }
  if (start === undefined || end === undefined) {
    return { ok: false, error: `could not locate the ${key} block in constitution.yaml` };
  }
  const anchors = new Set<string>();
  visit(pair.value, (_k, node) => {
    if (isNode(node) && node.anchor !== undefined) anchors.add(node.anchor);
  });
  if (anchors.size > 0) {
    return {
      ok: false,
      error: `the ${key} block carries a YAML anchor (an alias may point into it); edit it by hand`,
    };
  }
  // The node's range swallows the blank lines that follow it; give them back.
  const tail = /\n*$/.exec(source.slice(start, end))?.[0] ?? '';
  const rest = source.slice(end);
  const sep = tail !== '' || rest.startsWith('\n') ? tail : '\n';
  const text = `${source.slice(0, start)}${added}${sep}${rest}`;
  return verifyOthersUnchanged(source, text, key);
}

/**
 * Re-parse the spliced text and require every top-level key but the written one to deep-equal its
 * value before the splice; a mismatch refuses the write (pinned by settings-io.test.ts).
 */
function verifyOthersUnchanged(
  before: string,
  after: string,
  key: BlockKey,
): { ok: true; text: string } | { ok: false; error: string } {
  const a: unknown = parse(before);
  const b: unknown = parse(after);
  const rest = (v: unknown): Record<string, unknown> => {
    const r = z.record(z.string(), z.unknown()).safeParse(v);
    if (!r.success) return {};
    const { [key]: _drop, ...others } = r.data;
    return others;
  };
  if (!isDeepStrictEqual(rest(a), rest(b))) {
    return {
      ok: false,
      error: `writing the ${key} block would change other constitution blocks`,
    };
  }
  return { ok: true, text: after };
}

/** The raw top-level `key` block of a constitution file as parsed (`undefined` when absent or unparseable). */
export function readConstitutionBlock(raw: string | null, key: BlockKey): unknown {
  if (raw === null) return undefined;
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return undefined;
  const top = z.record(z.string(), z.unknown()).safeParse(doc.toJS());
  return top.success ? top.data[key] : undefined;
}

/** SHA-256 of a block with its keys sorted: the compare-and-set token of a block (flat blocks only). */
export function constitutionBlockSha256(block: unknown): string {
  const sorted =
    block !== null && typeof block === 'object' && !Array.isArray(block)
      ? Object.fromEntries(Object.entries(block).sort(([a], [b]) => (a < b ? -1 : 1)))
      : (block ?? {});
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

export type WriteConstitutionBlockResult =
  | { ok: true; text: string }
  | { ok: false; error: string; conflict?: true; busy?: true };

/** In-process tail per constitution path: the one queue every block writer in this process joins. */
const constitutionTails = new Map<string, Promise<void>>();

/**
 * The ONLY writer of a constitution block (`missions` from `saveMissionsSettings`, `initiatives` from
 * the web `constitutionSave`). Writers of the two blocks share one file, so:
 *  1. in process, writes queue on one promise chain per path (no interleaving, `constitutionTails`);
 *  2. every attempt is a compare-and-set on the SHA-256 of the raw file read before the splice: the
 *     file is read again just before `writeAtomic` and, if it changed, the splice is redone once on
 *     the new text; a second change is a `conflict`;
 *  3. `precondition(rawBeforeSplice)` runs inside both, so a caller's own token (the settings
 *     sha it showed the owner) is checked against the very text the splice is built from; false is a
 *     `conflict` with no retry.
 * Pinned by `__tests__/settings-io.test.ts` ("concurrent writers of two blocks lose neither").
 * Across processes: `withLock`, when a caller passes it, runs the whole read-splice-write inside a
 * cross-process lock the caller owns (extensions cannot import wiring, which has the lock primitive;
 * `writeConstitutionBlockLocked` in `packages/wiring/src/constitution-write-lock.ts` supplies it and
 * is what the web and the missions settings save call; pinned by
 * `packages/wiring/src/__tests__/constitution-write-lock.test.ts`).
 * Limitation: a caller that omits `withLock` has no cross-process exclusion: a writer in another
 * process landing between the re-read and the rename is lost.
 */
export async function writeConstitutionBlock(
  storage: Storage,
  path: string,
  key: BlockKey,
  block: object,
  precondition?: (raw: string | null) => boolean,
  withLock?: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<WriteConstitutionBlockResult> {
  const prev = constitutionTails.get(path) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => gate);
  constitutionTails.set(path, tail);
  await prev;
  try {
    const locked = withLock ?? (<T>(fn: () => Promise<T>) => fn());
    return await locked(async (): Promise<WriteConstitutionBlockResult> => {
      const sha = (raw: string | null) =>
        createHash('sha256')
          .update(raw ?? '')
          .digest('hex');
      for (let attempt = 0; attempt < 2; attempt++) {
        const raw = await storage.read(path);
        if (precondition !== undefined && !precondition(raw)) {
          return {
            ok: false,
            conflict: true,
            error: `constitution ${key} changed since it was read`,
          };
        }
        const next = renderConstitutionWithBlock(raw, key, block);
        if (!next.ok) return next;
        if (sha(await storage.read(path)) === sha(raw)) {
          await storage.writeAtomic(path, next.text);
          return next;
        }
      }
      return {
        ok: false,
        conflict: true,
        error: 'constitution.yaml kept changing while it was saved; try again',
      };
    });
  } finally {
    release();
    if (constitutionTails.get(path) === tail) constitutionTails.delete(path);
  }
}
