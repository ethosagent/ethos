/**
 * Build the Ethos map's data: collect -> build -> layout -> validate -> emit.
 *
 *   • docs/src/guide/generated/graph.ts — typed Graph literal for the client.
 *   • docs/static/guide.md              — the same content as plain text, for agents.
 *
 * Both are gitignored. Run via `pnpm --filter docs generate:guide`; `prebuild` and
 * `typecheck` run it first. The docs build is the only enforcer of the real repo (no root test
 * generates it). In validate.ts (V8) caps on curated input fail the build; caps on generated
 * nodes print as warnings in the summary line. Nothing is trimmed.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Graph } from '../src/guide/schema';
import { build } from './guide/build';
import { collectSources } from './guide/collect';
import { emitGraphTs, emitGuideMd, writeAtomic } from './guide/emit';
import { layout } from './guide/layout';
import { validate } from './guide/validate';

declare const __dirname: string | undefined;
const SCRIPT_DIR =
  typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = join(SCRIPT_DIR, '..', '..');

export interface GuideOutput {
  graph: Graph;
  graphTs: string;
  guideMd: string;
  /** Non-fatal findings from validate.ts (generated nodes over a cap). */
  warnings: string[];
}

/** Collect, build, lay out and validate. Every V-check runs; the first failure throws. */
export function generateGuide(repoRoot: string): GuideOutput {
  const tourRel = 'docs/guide/tour.yaml';
  if (!existsSync(join(repoRoot, tourRel))) {
    throw new Error(`${tourRel} is missing; the map needs its authored tour (docs/guide/)`);
  }
  const sources = collectSources(repoRoot);
  const graph = layout(build(sources));
  const warnings = validate(graph, sources);
  return { graph, graphTs: emitGraphTs(graph), guideMd: emitGuideMd(graph), warnings };
}

function main(): void {
  const { graph, graphTs, guideMd, warnings } = generateGuide(DEFAULT_ROOT);
  writeAtomic(join(DEFAULT_ROOT, 'docs/src/guide/generated/graph.ts'), graphTs);
  writeAtomic(join(DEFAULT_ROOT, 'docs/static/guide.md'), guideMd);
  console.log(
    `[guide] ${graph.nodes.length} nodes, ${graph.edges.length} edges, ${graph.tour.chapters.length} chapters, ${graph.tour.steps.length} tour steps → src/guide/generated/graph.ts, static/guide.md · warnings: ${warnings.length === 0 ? 'none' : warnings.join('; ')}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
