// A run's view of `archive.eligible(pid, ctx)`: read once, re-read only after something that can change
// it. `eligible` is a correlated-subquery scan, and the loop used to repeat it per generation, per
// child (admission peers) and twice at the end.
//
// Invalidation rule (the only one): an admission or a re-anchor. A rejected, invalid or deferred child
// is not `root`/`admitted`, so it never enters the list; an evaluation recorded for an already
// eligible variant is never repeated inside a run. Pinned by `__tests__/generation.test.ts`
// "reads the eligible set once per admission, not per child".

import type { EligibleVariant, SQLiteEvolutionArchive } from './store';

export class EligibleView {
  private list: EligibleVariant[] | null = null;
  private readonly scores = new Map<string, ReadonlyMap<string, number>>();

  constructor(
    private readonly archive: SQLiteEvolutionArchive,
    private readonly personalityId: string,
    private readonly ctx: string,
  ) {}

  all(): EligibleVariant[] {
    this.list ??= this.archive.eligible(this.personalityId, this.ctx);
    return this.list;
  }

  /** Call after an admission has been recorded (its variant row AND its train evaluation). */
  invalidate(): void {
    this.list = null;
  }

  /** Task id to score of the variant's latest train evaluation in `ctx`. */
  scoresOf(id: string): ReadonlyMap<string, number> {
    let s = this.scores.get(id);
    if (s === undefined) {
      s = new Map(
        (this.archive.latestEvaluation(id, this.ctx, 'train')?.scores ?? []).map((r) => [
          r.taskId,
          r.score,
        ]),
      );
      this.scores.set(id, s);
    }
    return s;
  }

  /** The best eligible variant of `epoch`; the earliest wins a tie. */
  top(epoch: number): EligibleVariant | undefined {
    let top: EligibleVariant | undefined;
    for (const v of this.all()) {
      if (v.epoch !== epoch) continue;
      if (top === undefined || v.alpha > top.alpha) top = v;
    }
    return top;
  }
}
