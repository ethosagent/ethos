// Shared fixture of the generation tests: stub eval suite, archive and deps (plan 05 Tasks E3, E4).

import { serializeLivingSoul } from '@ethosagent/personalities';
import { VariantBlobs } from '../../blobs';
import type { ClimbDeps, EvolutionOptions, LivePersonality } from '../../generation';
import { SQLiteEvolutionArchive } from '../../store';
import type {
  EvalSuitePort,
  EvalTaskRef,
  EvalTaskScore,
  MaterializedVariant,
  MutationOp,
} from '../../types';
import { MemoryStore } from './memory-store';

export const SOUL = serializeLivingSoul({
  core: 'Core.\n',
  expression: 'Be brief.\n',
  learningLog: [],
});
// Five tools: toolBucket 1. Removing two gives toolBucket 0, a different quality-diversity cell.
export const LIVE_FILES: Record<string, string | null> = {
  'SOUL.md': SOUL,
  'toolset.yaml': '- a\n- b\n- c\n- d\n- e\n',
  'config.yaml': 'name: Sage\nmodel: m1\n',
};
export const live: LivePersonality = {
  dir: '/h/personalities/sage',
  files: LIVE_FILES,
  hasSkillsDir: false,
};

export const TRAIN: EvalTaskRef[] = ['t1', 't2', 't3', 't4'].map((id) => ({
  id,
  split: 'train',
  prompt: `prompt ${id}`,
}));
export const HELDOUT: EvalTaskRef[] = Array.from({ length: 10 }, (_, i) => ({
  id: `h${String(i).padStart(2, '0')}`,
  split: 'heldout',
  prompt: `secret heldout ${i}`,
}));

export const text = (v: MaterializedVariant): string =>
  v.shadows.map((s) => `${s.path}=${s.content ?? ''}`).join('\n');
export const has = (v: MaterializedVariant, s: string): boolean => text(v).includes(s);

export interface Call {
  variantId: string;
  split: string;
  tasks: number;
}

export function stub(
  scoreOf: (v: MaterializedVariant, split: string, taskId: string) => number,
  over: { stoppedBy?: (call: number) => 'complete' | 'budget' | 'error' } = {},
) {
  const calls: Call[] = [];
  const suite: EvalSuitePort = {
    async resolve(personalityId) {
      return { suiteId: 's', version: 'v1', personalityId };
    },
    async tasks(_s, split) {
      return split === 'train' ? TRAIN : HELDOUT;
    },
    async run(input) {
      const pool = input.split === 'train' ? TRAIN : HELDOUT;
      const ids = input.taskIds ?? pool.map((t) => t.id);
      calls.push({ variantId: input.variant.variantId, split: input.split, tasks: ids.length });
      const scores: EvalTaskScore[] = ids.map((id) => {
        const s = scoreOf(input.variant, input.split, id);
        return {
          taskId: id,
          score: s,
          passed: s >= 1,
          method: 'contains',
          verified: false,
          feedback: input.split === 'train' ? 'fb' : null,
          response: 'r',
          toolCalls: [],
          costUsd: 0.1,
          error: null,
          flags: [],
        };
      });
      return {
        suite: input.suite,
        split: input.split,
        scores,
        totalCostUsd: ids.length * 0.1,
        stoppedBy: over.stoppedBy?.(calls.length) ?? 'complete',
      };
    },
  };
  return { suite, calls };
}

export const open: SQLiteEvolutionArchive[] = [];
/** Close every archive `setup` opened; call from `afterEach`. */
export function closeArchives(): void {
  for (const a of open.splice(0)) a.close();
}

export function setup(suite: EvalSuitePort, ops: MutationOp[], over: Partial<ClimbDeps> = {}) {
  const archive = new SQLiteEvolutionArchive(':memory:');
  open.push(archive);
  const store = new MemoryStore();
  let i = 0;
  const deps: ClimbDeps = {
    archive,
    blobs: new VariantBlobs(store),
    suite,
    loopFactory: async () => ({
      loop: {},
      runOptions: { dryRun: true, temperature: 0 },
      dispose: async () => {},
    }),
    mutator: { propose: async () => ops[Math.min(i++, ops.length - 1)] ?? null },
    checks: { validate: async () => ({ ok: true }) },
    textChecks: { secrets: () => false, injection: () => false },
    redact: (s) => s,
    readLive: async () => live,
    context: { evalMode: 'dry' },
    now: () => '2026-12-01T00:00:00.000Z',
    ...over,
  };
  return { deps, archive };
}

export const opts = (over: Partial<EvolutionOptions> = {}): EvolutionOptions => ({
  personalityId: 'sage',
  generations: 1,
  maxCostUsdPerRun: 100,
  maxCostUsdPerGeneration: 100,
  maxTrainTasks: 40,
  childrenPerGeneration: 1,
  smokeTasks: 0,
  seed: 1,
  ...over,
});
export const rewrite = (t: string): MutationOp => ({
  kind: 'expression.rewrite',
  text: `${t}\n`,
  rationale: 'r',
});
export const removeTools = (tools: string[]): MutationOp => ({
  kind: 'toolset.remove',
  tools,
  rationale: 'r',
});
export const reasonOf = (a: SQLiteEvolutionArchive, id: string | null) =>
  a.getVariant(id ?? '')?.statusReason;
