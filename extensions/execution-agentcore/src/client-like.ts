// The narrow facade the AgentCore provider talks to (plan 08 Task 2.4). The real one
// (`createAgentCoreClient`, ./client.ts) wraps `@aws-sdk/client-bedrock-agentcore` and `-control`
// (both 3.1169.0); tests inject a recorder through `createAgentCoreSandboxProvider(ctx, { client })`,
// so `pnpm test` never reaches AWS. The facade is bound to one region, one credential set and one
// code interpreter id, so its methods take only a session id.
//
// Reads that carry server data return `unknown`: the provider narrows them with Zod
// (./schemas.ts), never with a cast.

import type { AgentCoreMount } from './map';

/** Static AWS credentials resolved from the vault refs; the SDK is given exactly these. */
export interface AgentCoreCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface AgentCoreConnection {
  region: string;
  credentials: AgentCoreCredentials;
  codeInterpreterId: string;
}

export interface AgentCoreStartOpts {
  /** Carries the box's tags (`encodeSessionName`). */
  name: string;
  sessionTimeoutSeconds: number;
  /** Idempotency token (`clientToken`), so a retried start does not leave a second session. */
  clientToken: string;
  mount?: AgentCoreMount;
}

export interface AgentCoreRunOpts {
  /** This command only. */
  env: Record<string, string>;
  cwd: string;
  signal?: AbortSignal;
  onStdout(data: string): void;
  onStderr(data: string): void;
}

export interface AgentCoreClientLike {
  /** `StartCodeInterpreterSession`. */
  startSession(opts: AgentCoreStartOpts): Promise<unknown>;
  /** `StopCodeInterpreterSession`. */
  stopSession(sessionId: string): Promise<void>;
  /** `GetCodeInterpreterSession`. */
  getSession(sessionId: string): Promise<unknown>;
  /** Every page of `ListCodeInterpreterSessions` with this status. */
  listSessions(status: 'READY' | 'TERMINATED'): Promise<unknown[]>;
  /** `InvokeCodeInterpreter` `executeCommand`, streamed through the callbacks; a non-zero exit is a result. */
  run(sessionId: string, cmd: string, opts: AgentCoreRunOpts): Promise<{ exitCode: number }>;
  /** `readFiles` for one path: the `CodeInterpreterResult`. */
  readFile(sessionId: string, path: string): Promise<unknown>;
  /** `writeFiles` for one path: the `CodeInterpreterResult`. */
  writeFile(sessionId: string, path: string, data: Uint8Array): Promise<unknown>;
  /** The control plane's `GetCodeInterpreter` for the bound interpreter id. */
  getInterpreter(): Promise<unknown>;
}

export type AgentCoreClientFactory = (conn: AgentCoreConnection) => AgentCoreClientLike;
