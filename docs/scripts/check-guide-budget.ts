import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  type Chunk,
  checkGuide,
  formatTable,
  makeChunk,
  referencedScripts,
  sampleRoutes,
  summarise,
} from './guide/budget';

// Post-build budget for /guide (plan D7). Run after `docusaurus build`:
//   pnpm --filter docs check:guide-budget [buildDir]
// Exit 1 and a table on any breach. The checks live in guide/budget.ts (guide-budget.test.ts).

const buildDir = resolve(process.argv[2] ?? 'build');
const jsDir = join(buildDir, 'assets', 'js');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const chunks = readdirSync(jsDir)
  .filter((f) => f.endsWith('.js'))
  .map((f) => makeChunk(f, readFileSync(join(jsDir, f), 'utf8')));
const byFile = new Map(chunks.map((c) => [c.file, c]));

// A route's HTML names only runtime~main and main; those two are scanned for every route.
const shared = chunks.filter((c) => /^(?:runtime~)?main\./.test(c.file));
const htmlFiles = walk(buildDir)
  .filter((f) => f.endsWith('index.html'))
  .map((f) => relative(buildDir, f));

const otherRoutes = sampleRoutes(htmlFiles).map((route) => {
  const file = join(buildDir, route === '/' ? '' : route, 'index.html');
  const referenced = referencedScripts(readFileSync(file, 'utf8'))
    .map((u) => byFile.get(u.split('/').pop() ?? ''))
    .filter((c): c is Chunk => c !== undefined);
  return { route, chunks: [...new Set([...shared, ...referenced])] };
});

const guideHtml = join(buildDir, 'guide', 'index.html');
const rows = checkGuide({
  chunks,
  guideHtmlBytes: statSync(guideHtml).size,
  otherRoutes,
});

console.log(`${formatTable(rows)}\n${summarise(rows)}`);
if (rows.some((r) => !r.ok)) process.exit(1);
