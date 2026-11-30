/**
 * Build the Ethos map's data: collect -> build -> layout -> validate -> emit.
 *
 *   • docs/src/guide/generated/graph.ts — typed Graph literal for the client.
 *   • docs/static/guide.md              — the same content as plain text, for agents.
 *
 * Both are gitignored. Run via `pnpm --filter docs generate:guide`; `prebuild` and
 * `typecheck` run it first. The caps in validate.ts (V8) fail the build; nothing is trimmed.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  /** Failures the skeleton run reported instead of throwing (always empty once docs/guide/ exists). */
  warnings: string[];
  /** True when docs/guide/ does not exist yet, so the tour checks were skipped. */
  skeleton: boolean;
}

export function generateGuide(repoRoot: string): GuideOutput {
  const guideDir = join(repoRoot, 'docs/guide');
  const hasGuideDir = existsSync(guideDir);
  if (hasGuideDir && !existsSync(join(guideDir, 'tour.yaml'))) {
    throw new Error('docs/guide/ exists but docs/guide/tour.yaml is missing; author the tour');
  }
  const sources = collectSources(repoRoot);
  // Skeleton mode is only for a repo that has no docs/guide/ at all (before the content task T3):
  // placeholder chapters keep GraphSchema happy, V5 and V14 (which judge the tour) are skipped, and any
  // other failure is printed as a warning instead of stopping the build. Once docs/guide/ exists, every
  // check runs and the first failure throws.
  const skeleton = !hasGuideDir;
  if (skeleton) {
    sources.tour = {
      chapters: ['One', 'Two', 'Three'].map((t, i) => ({ id: `placeholder-${i + 1}`, title: t })),
      steps: [],
    };
  }
  const graph = layout(build(sources));
  const warnings: string[] = [];
  validate(
    graph,
    sources,
    skeleton ? { skip: ['V5', 'V14'], onFailure: (e) => warnings.push(e.message) } : {},
  );
  return { graph, graphTs: emitGraphTs(graph), guideMd: emitGuideMd(graph), skeleton, warnings };
}

function main(): void {
  const out = generateGuide(DEFAULT_ROOT);
  writeAtomic(join(DEFAULT_ROOT, 'docs/src/guide/generated/graph.ts'), out.graphTs);
  writeAtomic(join(DEFAULT_ROOT, 'docs/static/guide.md'), out.guideMd);
  for (const w of out.warnings) console.warn(`[guide] skeleton warning: ${w}`);
  const { graph } = out;
  const tour = out.skeleton
    ? 'no tour yet (docs/guide/ is absent)'
    : `${graph.tour.chapters.length} chapters, ${graph.tour.steps.length} tour steps`;
  console.log(
    `[guide] ${graph.nodes.length} nodes, ${graph.edges.length} edges, ${tour} → src/guide/generated/graph.ts, static/guide.md`,
  );
}

if (process.argv[1]?.endsWith('generate-guide.ts')) main();
