// Errors the sandbox backend and lifecycle manager raise to their callers.
// Each carries a stable `code` callers branch on.

import { SandboxProviderError } from '@ethosagent/types';

/** A port error with one of `codes` (manager.ts branches on `not_found`, `snapshot_expired`). */
export const isProviderError = (e: unknown, ...codes: string[]): e is SandboxProviderError =>
  e instanceof SandboxProviderError && codes.includes(e.code);
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class SandboxWorkspaceRequiredError extends Error {
  readonly code = 'SANDBOX_WORKSPACE_REQUIRED';
  constructor() {
    super(
      'sandbox exec needs ExecOpts.workspaceKey (deriveWorkspaceKey); a default shared workspace is never used',
    );
    this.name = 'SandboxWorkspaceRequiredError';
  }
}

/** A goal's workspace is gone; it is never silently recreated empty. */
export class SandboxWorkspaceLostError extends Error {
  readonly code = 'workspace_lost';
  constructor(
    readonly workspaceKey: string,
    readonly reason: string,
  ) {
    super(`workspace ${workspaceKey} was lost (${reason}); it is not recreated empty`);
    this.name = 'SandboxWorkspaceLostError';
  }
}

/** The per-workspace compute cap `execution.sandbox.maxCostUsd` was reached (plan 08 S12). */
export class SandboxBudgetError extends Error {
  readonly code = 'SANDBOX_BUDGET';
  constructor(
    readonly workspaceKey: string,
    readonly capUsd: number,
    readonly spentUsd: number,
  ) {
    super(
      `workspace ${workspaceKey} reached execution.sandbox.maxCostUsd ($${capUsd}; spent $${spentUsd.toFixed(4)}); it is hibernated and further commands are refused`,
    );
    this.name = 'SandboxBudgetError';
  }
}

/** A bound secret ref did not resolve. Names the ref, never a value. */
export class SandboxSecretMissingError extends Error {
  readonly code = 'SANDBOX_SECRET_MISSING';
  constructor(
    readonly envName: string,
    readonly ref: string,
  ) {
    super(`sandbox env ${envName} is bound to secret ref ${ref}, which is not set`);
    this.name = 'SandboxSecretMissingError';
  }
}

/** Another holder (a newer goal run) owns this workspace; the caller is superseded. */
export class SandboxHolderError extends Error {
  readonly code = 'SANDBOX_HOLDER_SUPERSEDED';
  constructor(
    readonly workspaceKey: string,
    readonly holder: string,
  ) {
    super(`workspace ${workspaceKey} is held by another holder; ${holder} is superseded`);
    this.name = 'SandboxHolderError';
  }
}
