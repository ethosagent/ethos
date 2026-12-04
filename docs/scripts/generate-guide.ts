/**
 * Build the Ethos map's data: collect -> build -> layout -> validate -> emit.
 *
 *   • docs/src/guide/generated/graph.ts — typed Graph literal for the client.
 *   • docs/static/guide.md              — the same content as plain text, for agents.
 *
 * Both are gitignored. Run via `pnpm --filter docs generate:guide`; `prebuild` and
 * `typecheck` run it first. The docs build is the only enforcer of the real repo (no root test
 * generates it). Every V-check in validate.ts fails the build; nothing is trimmed.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Graph } from '../src/guide/schema';
import { clusterStats } from '../src/guide/spatial';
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
}

/** Collect, build, lay out and validate. Every V-check runs; the first failure throws. */
export function generateGuide(repoRoot: string): GuideOutput {
  const tourRel = 'docs/guide/tour.yaml';
  if (!existsSync(join(repoRoot, tourRel))) {
    throw new Error(`${tourRel} is missing; the map needs its authored tour (docs/guide/)`);
  }
  const sources = collectSources(repoRoot);
  const graph = layout(build(sources));
  validate(graph, sources);
  return { graph, graphTs: emitGraphTs(graph), guideMd: emitGuideMd(graph) };
}

function main(): void {
  const { graph, graphTs, guideMd } = generateGuide(DEFAULT_ROOT);
  const { minHubDistance, maxClusterRadius } = clusterStats(graph);
  writeAtomic(join(DEFAULT_ROOT, 'docs/src/guide/generated/graph.ts'), graphTs);
  writeAtomic(join(DEFAULT_ROOT, 'docs/static/guide.md'), guideMd);
  console.log(
    `[guide] ${graph.nodes.length} nodes, ${graph.edges.length} edges, ${graph.tour.chapters.length} chapters, ${graph.tour.steps.length} tour steps → src/guide/generated/graph.ts, static/guide.md · hubs ${minHubDistance.toFixed(0)} apart, clusters <= ${maxClusterRadius.toFixed(0)} radius`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
