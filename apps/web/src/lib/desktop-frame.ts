import { z } from 'zod';

// The desktop frame a `desktop_*` tool_end carries (plan 08 Task 6.5). Lives in
// lib/ because the chat reducer parses it, and lib/ does not import components/.

/**
 * `tool_end.structured` of every `desktop_*` tool (written by
 * `extensions/tools-desktop/src/tools/common.ts`). `structured` is an open bag
 * on the wire, so it is parsed here, never cast.
 */
export const DesktopFrameStructuredSchema = z.object({
  _uiType: z.literal('desktop_frame'),
  sessionId: z.string().min(1),
  runSeq: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
});

export interface DesktopFrameRef {
  sessionId: string;
  runSeq: number;
  step: number;
}

/** The ref a `desktop_frame` payload names, or null for any other payload. */
export function parseDesktopFrame(structured: unknown): DesktopFrameRef | null {
  const parsed = DesktopFrameStructuredSchema.safeParse(structured);
  if (!parsed.success) return null;
  const { sessionId, runSeq, step } = parsed.data;
  return { sessionId, runSeq, step };
}

/** `GET /desktop/frames/:sessionId/:runSeq/:step.png` (contract: routes/desktop.ts, Task 6.1). */
export function desktopFrameUrl(ref: DesktopFrameRef): string {
  return `/desktop/frames/${encodeURIComponent(ref.sessionId)}/${ref.runSeq}/${ref.step}.png`;
}

/** Whether any assistant turn in `turns` carries a `desktop_frame` block. */
export function transcriptHasDesktopFrame(
  turns: ReadonlyArray<{ role: string; blocks?: ReadonlyArray<{ kind: string }> }>,
): boolean {
  return turns.some(
    (turn) =>
      turn.role === 'assistant' && (turn.blocks ?? []).some((b) => b.kind === 'desktop_frame'),
  );
}
