import { extname, isAbsolute, relative, resolve } from 'node:path';
import { redactString } from '@ethosagent/safety-redact';
import type { ExecutionBackend, Storage } from '@ethosagent/types';

/**
 * Reference to an operator-authored script under the scripts directory
 * (`<state dir>/scripts/`, `~/.ethos/scripts/` by default). `file` is relative to that directory —
 * absolute paths and `..` traversal are rejected at create AND run time.
 * The interpreter is fixed by extension (`.sh` → bash, `.py` → python3);
 * shebangs are deliberately not honored. The file must already exist at
 * create time — an agent cannot write-then-schedule its own script.
 */
export interface ScriptRef {
  /** Path relative to the scripts directory. Only .sh and .py are allowed. */
  file: string;
  /** Wall-clock limit in seconds. Default 60, max 600. */
  timeoutSeconds?: number;
}

// ---------------------------------------------------------------------------
// Script execution — zero-LLM `script:` jobs and `precheck` gates. All
// execution flows through an ExecutionBackend (never raw child_process) so
// the operator's sandbox posture applies to cron scripts too.
// ---------------------------------------------------------------------------

export const DEFAULT_SCRIPT_TIMEOUT_SECONDS = 60;
export const MAX_SCRIPT_TIMEOUT_SECONDS = 600;
/** A precheck exiting with this code skips the LLM turn entirely. */
export const PRECHECK_SKIP_EXIT_CODE = 78;

/** Interpreter fixed by extension — shebangs deliberately NOT honored. */
const SCRIPT_INTERPRETERS: Record<string, string> = {
  '.sh': 'bash',
  '.py': 'python3',
};

export interface ScriptRunOutcome {
  /** True when the script ran to completion (any exit code). False on
   *  timeout, spawn failure, or a missing/invalid script file. */
  ok: boolean;
  exitCode: number | null;
  /** Secret-redacted stdout. */
  stdout: string;
  /** Secret-redacted stderr. */
  stderr: string;
  /** Human-readable reason, set only when ok === false. */
  failure?: string;
}

function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Resolve a script ref against the scripts directory with hard guards:
 *  no absolute paths, no `..` traversal, interpreter fixed by extension. */
export function resolveScriptFile(
  ref: ScriptRef,
  scriptsDir: string,
  label: string,
): { absPath: string; interpreter: string } {
  if (!ref.file) throw new Error(`${label}.file is required`);
  if (ref.timeoutSeconds !== undefined) {
    if (
      !Number.isInteger(ref.timeoutSeconds) ||
      ref.timeoutSeconds < 1 ||
      ref.timeoutSeconds > MAX_SCRIPT_TIMEOUT_SECONDS
    ) {
      throw new Error(
        `${label}.timeoutSeconds must be an integer between 1 and ${MAX_SCRIPT_TIMEOUT_SECONDS}`,
      );
    }
  }
  if (isAbsolute(ref.file)) {
    throw new Error(`${label} path must be relative to the scripts directory: "${ref.file}"`);
  }
  const absPath = resolve(scriptsDir, ref.file);
  const rel = relative(scriptsDir, absPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`${label} path escapes the scripts directory: "${ref.file}"`);
  }
  const interpreter = SCRIPT_INTERPRETERS[extname(absPath)];
  if (!interpreter) {
    throw new Error(
      `${label} "${ref.file}" has an unsupported extension — only .sh (bash) and .py (python3) scripts are allowed`,
    );
  }
  return { absPath, interpreter };
}

export interface RunScriptFileOpts {
  storage: Storage;
  executionBackend: ExecutionBackend;
  /** Directory the script ref resolves against. Required — hosts pass
   *  `ethosScriptsDir()` from `@ethosagent/config`. */
  scriptsDir: string;
  /** Raw text piped to the script's stdin (e.g. a webhook request body). */
  stdin?: string;
  /** Label used in error messages: 'script' | 'precheck' | 'prefilter'. */
  label?: string;
}

/**
 * Run an operator-authored script from the scripts directory through an
 * ExecutionBackend. Shared by cron `script:` jobs / `precheck` gates and the
 * webhook prefilter — same path guards, same fixed-interpreter rule, same
 * secret redaction. Never throws — outcomes (including timeout and missing
 * file) are returned for the caller to apply its own semantics.
 */
export async function runScriptFile(
  ref: ScriptRef,
  opts: RunScriptFileOpts,
): Promise<ScriptRunOutcome> {
  const scriptsDir = opts.scriptsDir;
  const label = opts.label ?? 'script';
  let absPath: string;
  let interpreter: string;
  try {
    ({ absPath, interpreter } = resolveScriptFile(ref, scriptsDir, label));
  } catch (err) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      failure: err instanceof Error ? err.message : String(err),
    };
  }
  if (!(await opts.storage.exists(absPath))) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      failure: `script "${ref.file}" not found in ${scriptsDir}`,
    };
  }

  const timeoutSeconds = ref.timeoutSeconds ?? DEFAULT_SCRIPT_TIMEOUT_SECONDS;
  let stdout = '';
  let stderr = '';
  let exitCode: number | null = null;
  try {
    const cmd = `${interpreter} ${shellQuote(absPath)}`;
    for await (const chunk of opts.executionBackend.exec(cmd, {
      timeoutMs: timeoutSeconds * 1000,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
    })) {
      if (chunk.stream === 'stdout') stdout += chunk.data;
      else if (chunk.stream === 'stderr') stderr += chunk.data;
      else if (chunk.stream === 'exit') exitCode = chunk.code;
    }
  } catch (err) {
    const timedOut = errorCode(err) === 'EXEC_TIMEOUT';
    return {
      ok: false,
      exitCode: null,
      stdout: redactString(stdout),
      stderr: redactString(stderr),
      failure: timedOut
        ? `script "${ref.file}" timed out after ${timeoutSeconds}s`
        : `script "${ref.file}" failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    ok: true,
    exitCode: exitCode ?? -1,
    stdout: redactString(stdout),
    stderr: redactString(stderr),
  };
}
