// Per-check execution for the verifier: runs one locked check in the sandbox (or over http / file reads),
// stores its evidence and maps the result to a pass / fail / unverifiable outcome (decisions D1, P21, P24-P26).
//
// Split out of verifier.ts to hold the source-size gate; behaviour is unchanged. `verifyLocked` is the only
// caller. This module never writes goal status (single owner: GoalRunner). `stageLocked` re-hashes every locked
// file against the lock before it reaches the sandbox; `runCheck` redacts every detail it returns (pinned by
// verifier-d3-round3.test.ts "detail strings are redacted before they enter the verdict").
import type {
  CheckStrength,
  EvidenceKind,
  EvidenceRow,
  ExecutableCheck,
  Goal,
  GoalCheckLock,
} from '@ethosagent/types';
import { sha256Hex } from './canonical';
import { JUNIT_REPORT_PATH } from './docker-sandbox-scripts';
import { runHttpCheck } from './http-check';
import { type JUnitSummary, judgeTestReport, parseJUnit } from './junit';
import { LockViolationError } from './lock';
import { evaluateMatcher } from './matcher';
import type { CheckRunPlan, CheckRunResult } from './sandbox';
import { checkStrength, DEFAULT_TIMEOUT_SEC } from './spec';
import { compileSqlCheck, SQL_DSN_ENV } from './sql-check';
import type { CheckOutcome } from './verdict';
import type { GoalVerifierDeps } from './verifier';

const FAILURE_TAIL_CHARS = 600;
/** The reason a coder's retry brief gets for a missing report; it leads the gap, ahead of the output tail. */
const JUNIT_MISSING =
  `the junit report is missing: the check must write it to ${JUNIT_REPORT_PATH} ` +
  `(for jest-junit set JEST_JUNIT_OUTPUT_FILE=${JUNIT_REPORT_PATH}; ` +
  `for vitest use --outputFile.junit=${JUNIT_REPORT_PATH})`;
const SECRET_REF = /^\$\{secrets:([A-Za-z0-9_./-]+)\}$/;

export interface Ctx {
  goal: Goal;
  attemptN: number;
  lock: GoalCheckLock;
  signal: AbortSignal;
  /** Rows THIS call created, the only evidence `buildVerdict` sees. */
  rows: Map<string, EvidenceRow>;
  /** Every resolved secret of every check this call ran, under a unique label: the final redaction pass scrubs them all. */
  secrets: Map<string, string>;
  expired: () => boolean;
}

export interface CheckResult {
  outcome: CheckOutcome;
  /** Retry feedback for a failing check: description, reason and a redacted output tail. */
  gap?: string;
  /** The parsed report of a `junit` test check; `verifyLocked` reads it for `locked_tests_unseen`. */
  junit?: JUnitSummary;
}

function sanitizeSecretLabel(name: string): string {
  const s = name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 64);
  return /^[A-Za-z_]/.test(s) ? s : `_${s}`.slice(0, 64);
}

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createCheckRunner(deps: GoalVerifierDeps) {
  const { sandbox, evidence } = deps;

  async function put(
    ctx: Ctx,
    kind: EvidenceKind,
    producer: EvidenceRow['producer'],
    criterionId: string | null,
    text: string,
    mime: string,
    secretValues?: ReadonlyMap<string, string>,
  ): Promise<EvidenceRow> {
    const row = await evidence.put({
      goalId: ctx.goal.id,
      attemptN: ctx.attemptN,
      criterionId,
      kind,
      producer,
      mime,
      text,
      ...(secretValues && secretValues.size > 0 ? { secretValues } : {}),
    });
    ctx.rows.set(row.id, row);
    return row;
  }

  /** Last `FAILURE_TAIL_CHARS` of the already-redacted output; a residual-secret row yields nothing. */
  async function tailOf(rows: readonly EvidenceRow[]): Promise<string> {
    let out = '';
    for (const row of rows) {
      const r = await evidence.read(row, { operator: false });
      if ('text' in r && r.text.trim() !== '') out += `${out ? '\n' : ''}${r.text.trim()}`;
    }
    return out.slice(-FAILURE_TAIL_CHARS);
  }

  const unverifiable = (
    c: ExecutableCheck,
    detail: string,
    evidenceIds: string[] = [],
  ): CheckResult => ({
    outcome: {
      checkId: c.id,
      status: 'unverifiable',
      strength: checkStrength(c),
      detail,
      evidenceIds,
    },
  });

  async function failed(
    c: ExecutableCheck,
    detail: string,
    rows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const tail = await tailOf(rows);
    return {
      outcome: {
        checkId: c.id,
        status: 'fail',
        strength: checkStrength(c),
        detail,
        evidenceIds: rows.map((r) => r.id),
      },
      gap: `${c.description}: ${detail}${tail ? `\n${tail}` : ''}`,
    };
  }

  const passed = (
    c: ExecutableCheck,
    detail: string,
    rows: readonly EvidenceRow[],
    strength: CheckStrength = checkStrength(c),
  ): CheckResult => ({
    outcome: {
      checkId: c.id,
      status: 'pass',
      strength,
      detail,
      evidenceIds: rows.map((r) => r.id),
    },
  });

  /** Why the check was cut short, when the wall clock or the run's signal fired. */
  const abortDetail = (ctx: Ctx): string =>
    ctx.expired()
      ? `verification time limit (maxVerifySec ${deps.maxVerifySec}s) reached`
      : 'verification was aborted';

  // -------------------------------------------------------------------------------------------
  // one check
  // -------------------------------------------------------------------------------------------

  async function resolveSecret(
    ref: string,
    values: Map<string, string>,
  ): Promise<{ value: string } | { error: string }> {
    const m = SECRET_REF.exec(ref);
    if (!m) return { error: `${ref} is not a secret reference` };
    const name = m[1] ?? '';
    let value: string | null;
    try {
      value = await deps.secrets.get(name);
    } catch (err) {
      return { error: `secret ${name} could not be read: ${errText(err)}` };
    }
    if (value === null || value === '') return { error: `secret ${name} is not set` };
    values.set(sanitizeSecretLabel(name), value);
    return { value };
  }

  /**
   * Runs one check and returns its outcome with `detail` and `gap` redacted: the exact resolved secret
   * values this check used, then token shapes. Details hold matcher output, setup stderr and thrown error
   * text, and they reach the verdict, goals.db, the web UI and the worker's retry message.
   * Pinned by verifier-d3-round3.test.ts "detail strings are redacted before they enter the verdict".
   */
  async function runCheck(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const secretValues = new Map<string, string>();
    // Every check's resolved secrets join the call-wide map, so the final pass scrubs check A's secret out of check B's text.
    const keep = () => {
      for (const [label, value] of secretValues) {
        let name = label;
        for (let n = 2; ctx.secrets.has(name) && ctx.secrets.get(name) !== value; n++) {
          name = `${label.slice(0, 60)}_${n}`;
        }
        ctx.secrets.set(name, value);
      }
    };
    const clean = (r: CheckResult): CheckResult => ({
      outcome: { ...r.outcome, detail: evidence.redactText(r.outcome.detail, secretValues) },
      ...(r.gap === undefined ? {} : { gap: evidence.redactText(r.gap, secretValues) }),
      ...(r.junit === undefined ? {} : { junit: r.junit }),
    });
    if (ctx.signal.aborted) return clean(unverifiable(c, abortDetail(ctx)));
    try {
      let result: CheckResult;
      try {
        result = await runCheckInner(ctx, c, ws, lockedRows, secretValues);
      } finally {
        keep();
      }
      // An abort mid-check is not a judgement of the check.
      if (ctx.signal.aborted && result.outcome.status !== 'pass') {
        return clean(unverifiable(c, abortDetail(ctx), result.outcome.evidenceIds));
      }
      return clean(result);
    } catch (err) {
      if (err instanceof LockViolationError) throw err;
      if (ctx.signal.aborted) return clean(unverifiable(c, abortDetail(ctx)));
      deps.logger.warn('goal verifier: a check could not be run', {
        goalId: ctx.goal.id,
        checkId: c.id,
        err,
      });
      return clean(unverifiable(c, `the check could not be run: ${errText(err)}`));
    }
  }

  async function runCheckInner(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
    secretValues: Map<string, string>,
  ): Promise<CheckResult> {
    // P24: the images are the ones the lock recorded, never current config.
    const lockedImages = ctx.lock.payload.sandbox;
    switch (c.kind) {
      case 'http':
        return runHttp(ctx, c, secretValues);
      case 'file':
        return runFile(ctx, c, ws);
      case 'sql': {
        const image = lockedImages.imagesByDriver[c.driver];
        if (image === undefined) {
          return unverifiable(c, `the lock records no check image for the ${c.driver} driver`);
        }
        const dsn = await resolveSecret(c.dsn, secretValues);
        if ('error' in dsn) return unverifiable(c, dsn.error);
        const compiled = compileSqlCheck(c, image);
        const plan = basePlan(ctx, c, ws, {
          ...compiled,
          env: { ...compiled.env, [SQL_DSN_ENV]: dsn.value },
        });
        return runSandboxed(ctx, c, plan, secretValues);
      }
      case 'test':
      case 'command': {
        const env: Record<string, string> = {};
        if (c.kind === 'command') {
          for (const [name, ref] of Object.entries(c.env ?? {})) {
            const r = await resolveSecret(ref, secretValues);
            if ('error' in r) return unverifiable(c, r.error);
            env[name] = r.value;
          }
        }
        const lockedFiles = await stageLocked(ctx, c, lockedRows);
        const plan = basePlan(ctx, c, ws, {
          image: lockedImages.image,
          run: c.run,
          env,
          network: c.network === 'egress' ? 'bridge' : 'none',
          lockedFiles,
        });
        return runSandboxed(ctx, c, plan, secretValues);
      }
    }
  }

  function basePlan(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    over: Pick<CheckRunPlan, 'image' | 'run' | 'env' | 'network'> & {
      lockedFiles?: CheckRunPlan['lockedFiles'];
    },
  ): CheckRunPlan {
    return {
      goalId: ctx.goal.id,
      attemptN: ctx.attemptN,
      checkId: c.id,
      image: over.image,
      run: over.run,
      timeoutSec: c.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      network: over.network,
      env: over.env,
      workspace: {
        hostPath: ws,
        mode: c.kind === 'command' ? (c.workspace ?? 'snapshot') : 'snapshot',
      },
      lockedFiles: over.lockedFiles ?? [],
      wantJUnit: c.kind === 'test' && c.report === 'junit',
    };
  }

  /** Re-hash every locked file against the lock before it goes to the sandbox (D3 enforcer 4). */
  async function stageLocked(
    ctx: Ctx,
    c: ExecutableCheck,
    lockedRows: readonly EvidenceRow[],
  ): Promise<Array<{ path: string; content: string }>> {
    const paths = c.kind === 'test' || c.kind === 'command' ? (c.lockFiles ?? []) : [];
    const files: Array<{ path: string; content: string }> = [];
    for (const path of paths) {
      const entry = ctx.lock.payload.lockedFiles.find((f) => f.path === path);
      if (!entry) throw new LockViolationError(`locked file ${path} is not in the lock`);
      const row = lockedRows.find((r) => r.contentSha256 === entry.sha256);
      if (!row) throw new LockViolationError(`locked file ${path} has no stored bytes`);
      const read = await evidence.read(row, { operator: true });
      if (!('text' in read)) throw new LockViolationError(`locked file ${path}: ${read.refused}`);
      if (sha256Hex(read.text) !== entry.sha256) {
        throw new LockViolationError(`locked file ${path} differs from the lock`);
      }
      files.push({ path, content: read.text });
    }
    return files;
  }

  async function runSandboxed(
    ctx: Ctx,
    c: ExecutableCheck,
    plan: CheckRunPlan,
    secretValues: ReadonlyMap<string, string>,
  ): Promise<CheckResult> {
    const r = await sandbox.run(plan, ctx.signal);
    if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
    const isSql = c.kind === 'sql';
    const rows: EvidenceRow[] = [];
    rows.push(
      await put(
        ctx,
        isSql ? 'sql_result' : 'check_stdout',
        'runner',
        c.id,
        r.stdout,
        'text/plain',
        secretValues,
      ),
    );
    rows.push(await put(ctx, 'check_stderr', 'runner', c.id, r.stderr, 'text/plain', secretValues));
    if (r.junit !== null) {
      rows.push(await put(ctx, 'junit', 'runner', c.id, r.junit, 'application/xml', secretValues));
    }
    return mapRun(c, r, rows);
  }

  /** Decisions P21 and the D1 matchers: turn a sandbox result into a verdict for one check. */
  async function mapRun(
    c: ExecutableCheck,
    r: CheckRunResult,
    rows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const ids = rows.map((x) => x.id);
    if (r.setupFailed) {
      const cause = r.setupCause ?? 'infra';
      const line = r.stderr.trim().split('\n')[0] ?? '';
      const detail = `the check could not start (${cause}): ${line}`.trim();
      return cause === 'workspace' ? failed(c, detail, rows) : unverifiable(c, detail, ids);
    }
    const timeout = c.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    if (r.timedOut) return failed(c, `timeout after ${timeout}s`, rows);

    if (c.kind === 'test') {
      let summary: JUnitSummary | null = null;
      if (c.report === 'junit') {
        if (r.exitCode === null) return failed(c, 'the test process was killed', rows);
        // P25: a worker must not dodge a fail by breaking the report, so a missing report is a FAIL unless
        // our own docker cp result says the verifier could not fetch it (junitCause infra|limit, decided
        // from exit codes and the tar entry type, never worker text: P26). workspace or no cause is the
        // check's own doing.
        if (r.junit === null) {
          // A failing exit is a definite fail whatever the report says (P25 amendment 2); only a clean exit
          // with a report we could not fetch is the verifier's own problem.
          if (r.exitCode !== 0) return failed(c, `exit code ${r.exitCode}; ${JUNIT_MISSING}`, rows);
          if (r.junitCause === 'infra' || r.junitCause === 'limit') {
            return unverifiable(c, `the junit report could not be read (${r.junitCause})`, ids);
          }
          return failed(c, JUNIT_MISSING, rows);
        }
        const parsed = parseJUnit(r.junit, deps.junitMaxBytes);
        if ('error' in parsed) {
          // The same size cap the sandbox applies (junitCause 'limit'): a clean exit is the verifier's own
          // limit (unverifiable), a failing exit is still the check's own fail (P25 amendment 2).
          if ('limit' in parsed && parsed.limit) {
            return r.exitCode === 0
              ? unverifiable(
                  c,
                  'the junit report could not be read (limit): over the size cap',
                  ids,
                )
              : failed(
                  c,
                  `exit code ${r.exitCode}; the junit report is over the size cap (limit)`,
                  rows,
                );
          }
          return failed(c, `the junit report does not parse: ${parsed.error}`, rows);
        }
        summary = parsed;
      }
      const j = judgeTestReport(c, summary, r.exitCode ?? -1);
      const res = j.pass ? passed(c, j.detail, rows, j.strength) : await failed(c, j.detail, rows);
      return summary === null ? res : { ...res, junit: summary };
    }

    if (c.kind === 'sql') {
      if (r.exitCode !== 0)
        return failed(c, `the query failed (exit ${r.exitCode ?? 'none'})`, rows);
      const m = evaluateMatcher(c.expect, r.stdout, { truncated: r.stdoutTruncated });
      return m.ok ? passed(c, m.detail, rows) : failed(c, m.detail, rows);
    }

    if (c.kind === 'command') {
      const want = c.expectExit ?? 0;
      if (r.exitCode !== want) {
        return failed(c, `exit code must be ${want} but was ${r.exitCode ?? 'none'}`, rows);
      }
      if (c.stdout) {
        const m = evaluateMatcher(c.stdout, r.stdout, {
          truncated: r.stdoutTruncated,
          subject: 'stdout',
        });
        if (!m.ok) return failed(c, m.detail, rows);
      }
      if (c.stderr) {
        const m = evaluateMatcher(c.stderr, r.stderr, {
          truncated: r.stderrTruncated,
          subject: 'stderr',
        });
        if (!m.ok) return failed(c, m.detail, rows);
      }
      return passed(c, `exit code ${want}`, rows);
    }
    return unverifiable(c, 'unsupported check kind', ids);
  }

  async function runHttp(
    ctx: Ctx,
    c: Extract<ExecutableCheck, { kind: 'http' }>,
    secretValues: Map<string, string>,
  ): Promise<CheckResult> {
    let secretProblem: string | null = null;
    const res = await runHttpCheck(
      c,
      {
        fetch: deps.fetchFor?.(ctx.goal) ?? deps.fetch,
        resolveSecret: async (name) => {
          const r = await resolveSecret(`\${secrets:${name}}`, secretValues);
          if ('error' in r) {
            secretProblem = r.error;
            return null;
          }
          return r.value;
        },
      },
      ctx.signal,
    );
    if (secretProblem !== null) return unverifiable(c, secretProblem);
    if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
    const text =
      res.status === null
        ? `request failed: ${res.error ?? 'unknown error'}`
        : `HTTP ${res.status}\n\n${res.body}`;
    const row = await put(ctx, 'http_response', 'runner', c.id, text, 'text/plain', secretValues);
    if (res.status === null)
      return failed(c, `request failed: ${res.error ?? 'unknown error'}`, [row]);
    const expected = Array.isArray(c.expectStatus) ? c.expectStatus : [c.expectStatus];
    if (!expected.includes(res.status)) {
      return failed(c, `status must be ${expected.join(' or ')} but was ${res.status}`, [row]);
    }
    if (c.body_match) {
      const m = evaluateMatcher(c.body_match, res.body, {
        truncated: res.truncated,
        subject: 'body',
      });
      if (!m.ok) return failed(c, m.detail, [row]);
    }
    return passed(c, `status ${res.status}`, [row]);
  }

  async function runFile(
    ctx: Ctx,
    c: Extract<ExecutableCheck, { kind: 'file' }>,
    ws: string,
  ): Promise<CheckResult> {
    const [file] = await sandbox.readFiles(ws, [c.path], ctx.signal);
    if (!file) return unverifiable(c, 'the file could not be read');
    if ('error' in file) {
      if (file.error === 'missing') {
        if (c.exists) {
          const row = await put(
            ctx,
            'check_stdout',
            'runner',
            c.id,
            `${c.path}: missing`,
            'text/plain',
          );
          return failed(c, `${c.path} does not exist`, [row]);
        }
        const row = await put(
          ctx,
          'check_stdout',
          'runner',
          c.id,
          `${c.path}: missing`,
          'text/plain',
        );
        return passed(c, `${c.path} does not exist`, [row]);
      }
      if (file.error === 'no result' || file.error === 'output truncated') {
        return unverifiable(c, `${c.path} could not be read: ${file.error}`);
      }
      const row = await put(
        ctx,
        'check_stdout',
        'runner',
        c.id,
        `${c.path}: ${file.error}`,
        'text/plain',
      );
      return failed(c, `${c.path}: ${file.error}`, [row]);
    }
    const limit = c.maxBytes;
    const cut = limit !== undefined && Buffer.byteLength(file.content, 'utf-8') > limit;
    const content = cut
      ? Buffer.from(file.content, 'utf-8').subarray(0, limit).toString('utf-8')
      : file.content;
    const row = await put(ctx, 'check_stdout', 'runner', c.id, content, 'text/plain');
    if (!c.exists) return failed(c, `${c.path} exists`, [row]);
    if (c.content) {
      const m = evaluateMatcher(c.content, content, { truncated: cut, subject: 'content' });
      if (!m.ok) return failed(c, m.detail, [row]);
    }
    return passed(c, `${c.path} exists`, [row]);
  }

  return { put, runCheck };
}
