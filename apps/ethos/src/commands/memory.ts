import { readConfig } from '@ethosagent/config';
import { writeJson } from '../json-output';
import { getSecretsResolver, getStorage } from '../wiring';

/** The slice of `VectorMemoryProvider` this command uses; the real class is built by `index.ts`. */
export interface VectorMemoryHandle {
  showRecent(limit: number): { scopeId: string; key: string; createdAt: Date; content: string }[];
  add(content: string, scopeId: string): Promise<number>;
  exportAll(outputPath: string): Promise<number>;
  clear(): void;
  close(): void;
}

/**
 * `ethos memory <sub>` dispatch, extracted from index.ts (pure move). `openVector` is injected by
 * `index.ts` because apps may import `@ethosagent/memory-vector` only from the app-entry modules
 * (architecture.config.ts `app-entry-modules-compose`).
 */
export async function runMemory(
  args: string[],
  openVector: (dir: string, storage: ReturnType<typeof getStorage>) => Promise<VectorMemoryHandle>,
): Promise<void> {
  const sub = args[1] ?? 'show';
  const jsonMode = args.includes('--json');

  if (sub === 'history') {
    const { runMemoryHistory } = await import('./memory-history');
    await runMemoryHistory(args.slice(2));
    return;
  }

  if (sub === 'restore') {
    const { runMemoryRestore } = await import('./memory-restore');
    await runMemoryRestore(args.slice(2));
    return;
  }

  if (sub === 'pending') {
    const { runMemoryPending } = await import('./memory-pending');
    await runMemoryPending(args.slice(2));
    return;
  }

  if (sub === 'supersede') {
    const { runMemorySupersede } = await import('./memory-supersede');
    await runMemorySupersede(args.slice(2));
    return;
  }

  if (sub === 'retract') {
    const { runMemoryRetract } = await import('./memory-retract');
    await runMemoryRetract(args.slice(2));
    return;
  }

  const config = await readConfig(getStorage(), await getSecretsResolver());

  if (config?.memory === 'vector') {
    const { ethosDir: getDir } = await import('@ethosagent/config');
    const mem = await openVector(getDir(), getStorage());

    if (sub === 'show' || sub === '') {
      const records = mem.showRecent(20);
      if (jsonMode) {
        writeJson(
          records.map((r) => ({
            scopeId: r.scopeId,
            key: r.key,
            createdAt: r.createdAt.toISOString(),
            content: r.content,
          })),
        );
        mem.close();
        return;
      }
      if (records.length === 0) {
        console.log('No memory yet.');
      } else {
        for (const r of records) {
          console.log(`[${r.scopeId}/${r.key}] ${r.createdAt.toISOString().slice(0, 16)}`);
          console.log(r.content);
          console.log();
        }
      }
    } else if (sub === 'add') {
      const text = args.slice(2).join(' ');
      if (!text) {
        console.error('Usage: ethos memory add "<text>"');
        process.exit(1);
      }
      const n = await mem.add(text, 'memory');
      console.log(`Added ${n} chunk${n === 1 ? '' : 's'} to vector memory.`);
    } else if (sub === 'export') {
      const { join: pathJoin } = await import('node:path');
      const outPath = args[2] ?? pathJoin(getDir(), `memory-export-${Date.now()}.md`);
      const n = await mem.exportAll(outPath);
      if (n === 0) {
        console.log('Memory is empty - nothing to export.');
      } else {
        console.log(`Exported ${n} chunk${n === 1 ? '' : 's'} to ${outPath}`);
      }
    } else if (sub === 'clear') {
      const readline = await import('node:readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      await new Promise<void>((resolve) => {
        rl.question('Clear all vector memory? This cannot be undone. [y/N] ', (answer) => {
          rl.close();
          if (answer.toLowerCase() === 'y') {
            mem.clear();
            console.log('Vector memory cleared.');
          } else {
            console.log('Cancelled.');
          }
          resolve();
        });
      });
    } else {
      console.log('Usage: ethos memory [show | add "<text>" | export [path] | clear]');
    }
    mem.close();
  } else {
    // Markdown at ~/.ethos, or the vault under `memory: vault` — the files
    // the agent reads (commands/memory-file.ts).
    const { runMemoryFileCommand } = await import('./memory-file');
    await runMemoryFileCommand(sub, args, config, jsonMode);
  }
  return;
}
