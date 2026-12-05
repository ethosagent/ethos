// Rubric judging for the verifier: hands a rubric item and its runner evidence to the judge panel and stores
// the panel's rationale as evidence (decisions D4, D5).
//
// Split out of verifier.ts to hold the source-size gate; behaviour is unchanged. `verifyLocked` is the only caller.
import type { EvidenceKind, EvidenceRow, RubricItem } from '@ethosagent/types';
import type { Ctx } from './check-run';
import { LockViolationError } from './lock';
import type { JudgeInput } from './panel';
import type { RubricOutcome } from './verdict';
import type { GoalVerifierDeps } from './verifier';

/** Total characters of evidence handed to one judge call (each block is tailed to 30k by the panel). */
export const MAX_JUDGE_EVIDENCE_CHARS = 90_000;

type PutEvidence = (
  ctx: Ctx,
  kind: EvidenceKind,
  producer: EvidenceRow['producer'],
  criterionId: string | null,
  text: string,
  mime: string,
) => Promise<EvidenceRow>;

export function createRubricJudge(deps: GoalVerifierDeps, put: PutEvidence) {
  const { sandbox, evidence } = deps;

  const unjudged = (item: RubricItem): RubricOutcome => ({
    itemId: item.id,
    status: 'unverifiable',
    score: null,
    votes: [],
    evidenceIds: [],
    judgeFamily: 'cross',
  });

  async function judgeItem(
    ctx: Ctx,
    item: RubricItem,
    ws: string,
    inspected: boolean,
  ): Promise<RubricOutcome> {
    // No panel, or nothing was inspected (so there is no runner evidence to judge): unverifiable.
    if (!deps.panel || !inspected || ctx.signal.aborted) return unjudged(item);
    let out: RubricOutcome;
    try {
      const input: JudgeInput = {
        goalText: ctx.goal.goalText,
        item,
        evidence: await judgeEvidence(ctx, item, ws),
      };
      out = await deps.panel.judge(input, ctx.signal);
    } catch (err) {
      if (err instanceof LockViolationError) throw err;
      deps.logger.warn('goal verifier: the judge panel failed', {
        goalId: ctx.goal.id,
        itemId: item.id,
        err,
      });
      return unjudged(item);
    }
    if (out.votes.length === 0) return out;
    const text = out.votes
      .map(
        (v) =>
          `${v.alias} (${v.family}): met=${String(v.met)} score=${String(v.score)}${
            v.error ? ` error=${v.error}` : ''
          }\n${v.rationale}`,
      )
      .join('\n\n');
    const row = await put(ctx, 'judge_rationale', 'judge', item.id, text, 'text/plain');
    return { ...out, evidenceIds: [...out.evidenceIds, row.id] };
  }

  async function judgeEvidence(
    ctx: Ctx,
    item: RubricItem,
    ws: string,
  ): Promise<JudgeInput['evidence']> {
    const wants: readonly string[] =
      item.evidence.length > 0 ? item.evidence : ['diff', 'check_results'];
    const runnerKinds: ReadonlySet<EvidenceKind> = new Set([
      'check_stdout',
      'check_stderr',
      'junit',
      'http_response',
      'sql_result',
    ]);
    const picked: EvidenceRow[] = [];
    const add = (rows: Iterable<EvidenceRow>) => {
      for (const r of rows) if (!picked.some((p) => p.id === r.id)) picked.push(r);
    };
    const all = [...ctx.rows.values()];
    // Runner evidence first, claims last: the budget below cuts the claims first.
    if (wants.includes('diff')) add(all.filter((r) => r.kind === 'diff'));
    if (wants.includes('check_results')) {
      add(all.filter((r) => runnerKinds.has(r.kind) && r.criterionId !== null));
    }
    for (const w of wants) {
      if (!w.startsWith('files:')) continue;
      const path = w.slice('files:'.length);
      const [file] = await sandbox.readFiles(ws, [path], ctx.signal);
      if (file && 'content' in file) {
        // File bytes the worker wrote are a claim, never runner proof.
        add([await put(ctx, 'worker_artifact', 'worker', item.id, file.content, 'text/plain')]);
      }
    }
    if (wants.includes('worker_summary')) add(all.filter((r) => r.kind === 'worker_summary'));

    const out: JudgeInput['evidence'] = [];
    let left = MAX_JUDGE_EVIDENCE_CHARS;
    for (const row of picked) {
      if (left <= 0) break;
      const r = await evidence.read(row, { operator: false });
      if (!('text' in r)) continue; // residual-secret rows never go to a judge
      const text = r.text.length > left ? r.text.slice(-left) : r.text;
      left -= text.length;
      out.push({ id: row.id, kind: row.kind, producer: row.producer, text });
    }
    return out;
  }

  return { judgeItem };
}
