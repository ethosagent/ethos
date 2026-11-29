// Output scrub for execs that carried bound secrets (plan 07 D8). Every bound
// value is replaced literally with `‹secret:NAME›`, then `redactString`
// catches secret-shaped tokens nobody bound. `createInjectedScrubber` holds
// back `maxLen - 1` characters between chunks, so a value split across two
// chunks is still caught. Pinned by `__tests__/secret-scrub.test.ts`.
//
// Limitation: the `redactString` fallback runs per emitted piece, so an
// unbound secret-shaped token split across chunks may pass it; bound values
// never do.

import { redactString } from '@ethosagent/safety-redact';
import type { SecretsResolver } from '@ethosagent/types';

/** Below this a literal replace would mangle ordinary output; refused up front. */
export const MIN_SCRUBBABLE_SECRET_LENGTH = 8;

export class ShortSecretError extends Error {
  readonly code = 'SANDBOX_SECRET_TOO_SHORT';
  constructor(readonly secretName: string) {
    super(
      `sandbox secret binding ${secretName} is shorter than ${MIN_SCRUBBABLE_SECRET_LENGTH} characters and cannot be scrubbed from output`,
    );
    this.name = 'ShortSecretError';
  }
}

function replaceBound(text: string, entries: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  for (const [name, value] of entries) {
    if (out.includes(value)) out = out.split(value).join(`‹secret:${name}›`);
  }
  return out;
}

function sortedEntries(secrets: Record<string, string>): Array<readonly [string, string]> {
  // Longest first, so a value that contains another is replaced whole.
  return Object.entries(secrets).sort((a, b) => b[1].length - a[1].length);
}

/** Scrub one complete string. */
export function scrubInjected(text: string, secrets: Record<string, string>): string {
  return preparedScrub(secrets)(text);
}

/** `scrubInjected` with the values sorted once, for a caller that scrubs many strings. */
export function preparedScrub(secrets: Record<string, string>): (text: string) => string {
  const entries = sortedEntries(secrets);
  return (text) => redactString(replaceBound(text, entries));
}

/**
 * `NAME → SecretRef` resolved to `NAME → value` (what an exec binds), for an edge scrub. A ref
 * that is missing or fails to resolve is left out: there is nothing of it to scrub.
 */
export async function resolveBoundValues(
  boundEnv: Readonly<Record<string, string>>,
  secrets: SecretsResolver,
): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.entries(boundEnv).map(
      async ([name, ref]) => [name, await secrets.get(ref).catch(() => null)] as const,
    ),
  );
  return Object.fromEntries(entries.filter((e): e is readonly [string, string] => !!e[1]));
}

export interface InjectedScrubber {
  /** Scrub the next chunk; returns what is safe to emit now. */
  push(chunk: string): string;
  /** Emit whatever the carry buffer still holds. Call once, at stream end. */
  flush(): string;
}

/** One exec's bound values, validated and sorted once; its stdout and stderr scrubbers share it. */
export class PreparedSecrets {
  readonly entries: ReadonlyArray<readonly [string, string]>;
  /** Characters held back between chunks: the longest value, less one. */
  readonly hold: number;
  constructor(secrets: Record<string, string>) {
    for (const [name, value] of Object.entries(secrets)) {
      if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH) throw new ShortSecretError(name);
    }
    this.entries = sortedEntries(secrets);
    this.hold = this.entries.reduce((m, [, v]) => Math.max(m, v.length), 0) - 1;
  }
}

export const prepareSecrets = (secrets: Record<string, string>) => new PreparedSecrets(secrets);

export function createInjectedScrubber(
  secrets: Record<string, string> | PreparedSecrets,
): InjectedScrubber {
  const { entries, hold } = secrets instanceof PreparedSecrets ? secrets : prepareSecrets(secrets);
  let carry = '';
  return {
    push(chunk) {
      if (entries.length === 0) return redactString(chunk);
      const buf = replaceBound(carry + chunk, entries);
      if (hold <= 0 || buf.length <= hold) {
        carry = buf;
        return '';
      }
      // Never cut inside a replacement token: move the cut left past an open `‹`.
      let cut = buf.length - hold;
      const open = buf.lastIndexOf('‹', cut - 1);
      if (open >= 0 && buf.indexOf('›', open) >= cut) cut = open;
      carry = buf.slice(cut);
      return redactString(buf.slice(0, cut));
    },
    flush() {
      const rest = replaceBound(carry, entries);
      carry = '';
      return redactString(rest);
    },
  };
}
