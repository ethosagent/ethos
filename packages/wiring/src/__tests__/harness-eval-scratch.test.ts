import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createVariantEvalRunnerFactory, evolutionScratchDir } from '../evolution';

// Opus review of C1-C3: `EvalRunner` writes the full prompt and response of every task, held-out
// included, to its `outputPath`. The variant runner factory must use a per-run scratch path that
// skill-evolver's `analyzeEvalOutput` (which reads only the path its caller names, by default
// `<tasks>.eval.jsonl`) never sees.
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('variant eval output is scratch-only', () => {
  it('writes held-out task text under learning/evolution/runs/<runId> and nowhere else', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ethos-evo-scratch-'));
    dirs.push(dataDir);
    const storage = new FsStorage();
    const loop = {
      async *run() {
        yield { type: 'text_delta', text: 'HELDOUT-RESPONSE' };
        yield { type: 'done', text: 'HELDOUT-RESPONSE' };
      },
    };
    const seen: string[] = [];
    const factory = createVariantEvalRunnerFactory({ storage, dataDir, runId: 'run1' });
    const runner = factory({
      // biome-ignore lint/suspicious/noExplicitAny: a stub loop is enough for the output path
      loop: loop as any,
      runOptions: { dryRun: true, temperature: 0 },
      concurrency: 1,
      onTaskResult: (r) => seen.push(r.taskId),
    });
    await runner.run(
      [{ id: 'h1', prompt: 'HELDOUT-PROMPT' }],
      new Map([['h1', { id: 'h1', expected: 'x' }]]),
    );

    const scratch = evolutionScratchDir(dataDir, 'run1');
    const names = await storage.list(scratch);
    expect(names.length).toBeGreaterThan(0);
    const body = (await storage.read(join(scratch, names[0] ?? ''))) ?? '';
    expect(body).toContain('HELDOUT-PROMPT');

    // The default path `ethos eval run` uses (`<tasks>.eval.jsonl`) and the eval dir are untouched.
    expect(await storage.exists(join(dataDir, 'h1.eval.jsonl'))).toBe(false);
    expect(await storage.exists(join(dataDir, 'tasks.eval.jsonl'))).toBe(false);
    expect(scratch.startsWith(join(dataDir, 'learning', 'evolution', 'runs'))).toBe(true);
    expect(seen).toEqual(['h1']);
  });
});
