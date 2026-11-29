// Zod narrowing at the AgentCore boundary (plan 08 §Global constraints: never cast an SDK
// response). Shapes are the pinned SDKs' (`@aws-sdk/client-bedrock-agentcore@3.1169.0`,
// dist-types/models/models_0.d.ts: `StartCodeInterpreterSessionResponse` :2954,
// `GetCodeInterpreterSessionResponse` :2800, `CodeInterpreterSessionSummary` :2833,
// `CodeInterpreterResult` :6371, `ContentBlock` :6284; the control plane's
// `GetCodeInterpreterResponse.networkConfiguration`). A response that does not match is refused
// as `unknown`, never trusted.

import { narrowFor } from '@ethosagent/execution-sandbox';
import { z } from 'zod';

export const StartedSessionSchema = z.object({ sessionId: z.string().min(1) });

/** `GetCodeInterpreterSession` and each `ListCodeInterpreterSessions` item. */
export const SessionInfoSchema = z.object({
  sessionId: z.string().min(1),
  name: z.string().optional(),
  status: z.enum(['READY', 'TERMINATED']),
  createdAt: z.coerce.date(),
});
export type AgentCoreSessionInfo = z.infer<typeof SessionInfoSchema>;

/** A `readFiles` / `writeFiles` result: a `CodeInterpreterResult`. */
const ResourceSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  blob: z.instanceof(Uint8Array).optional(),
});
const ContentBlockSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  data: z.instanceof(Uint8Array).optional(),
  resource: ResourceSchema.optional(),
});
export const ToolResultSchema = z.object({
  content: z.array(ContentBlockSchema).default([]),
  isError: z.boolean().optional(),
});
export type AgentCoreToolResult = z.infer<typeof ToolResultSchema>;

/** The control plane's `GetCodeInterpreter` (only the network mode is used). */
export const InterpreterSchema = z.object({
  networkConfiguration: z.object({ networkMode: z.enum(['PUBLIC', 'SANDBOX', 'VPC']) }),
});

/** What every SDK error carries: `name` per exception class, `$metadata.httpStatusCode`. */
export const ErrorShapeSchema = z.object({
  name: z.string(),
  message: z.string(),
  $metadata: z.object({ httpStatusCode: z.number().optional() }).optional(),
});

/** The tags a session `name` carries (see `encodeSessionName`). */
export const TagsSchema = z.record(z.string(), z.string());

export const narrow = narrowFor('AgentCore');
