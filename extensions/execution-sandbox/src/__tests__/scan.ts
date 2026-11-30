// The scan behind every sandbox adapter's `__tests__/no-process-env.test.ts` (plan 08 §Global
// constraints: credentials come from the vault through the factory context, never the host env).
// archcheck's `tools-read-env-through-ctx` covers only `extensions/tools-*`, so this scan is the
// guarantee (CLAUDE.md rule 12). Test-only: it lives under `__tests__` (raw `node:fs` is a test
// tool here, apps/ethos/src/__tests__/no-raw-fs.test.ts skips these dirs) and is exported as the
// test-only subpath `@ethosagent/execution-sandbox/scan`, never built or loaded by production.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue;
      out.push(...walk(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** The non-test `.ts` files under `srcDir` (`__tests__` skipped). */
export function sourceFiles(srcDir: string): string[] {
  return walk(srcDir);
}

/**
 * Throws, naming each offender, when a non-test source file under `srcDir` mentions
 * the host env (`process` + `.env`), or when there is no source file at all. With `ignoreComments`, a `//` line may
 * name an SDK's ambient variable in prose.
 */
export function assertNoProcessEnv(srcDir: string, opts: { ignoreComments?: boolean } = {}): void {
  const files = walk(srcDir);
  if (files.length === 0) throw new Error(`no source files under ${srcDir}`);
  const offenders = files.filter((f) =>
    readFileSync(f, 'utf-8')
      .split('\n')
      .some(
        (line) =>
          !(opts.ignoreComments && line.trim().startsWith('//')) && /process\s*\.\s*env/.test(line),
      ),
  );
  if (offenders.length > 0) {
    throw new Error(`host env read in: ${offenders.map((f) => relative(srcDir, f)).join(', ')}`);
  }
}
