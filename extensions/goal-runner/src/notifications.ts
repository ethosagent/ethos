import type {
  ApprovalTier,
  GoalAwaitingHumanPayload,
  GoalOrigin,
  HookRegistry,
  Logger,
} from '@ethosagent/types';

// ---------------------------------------------------------------------------
// Gateway subscriber — wires goal hooks to channel notifications
// ---------------------------------------------------------------------------

/**
 * A channel approval card for a goal's drafted checks. Structural, like `GoalVerifierPort`: the
 * gateway host builds it (`createGoalApprovalCards`, apps/ethos/src/commands/gateway-approval.ts),
 * so goal-runner never imports an adapter or the review service.
 */
export interface GoalApprovalCards {
  /** True when a card was posted; false (or a throw) sends the text fallback instead. */
  postApprovalCard(input: {
    goalId: string;
    platform: string;
    chatId: string;
    tier: ApprovalTier;
  }): Promise<boolean>;
  /**
   * Extra lines for the text fallback of this goal (for example a weak-spec warning and the exact CLI
   * command). Absent or undefined: the plain text only.
   */
  fallbackNote?(goalId: string): string | undefined;
}

/** What a channel gets when a goal waits on a human and no card was posted: the web path and the CLI. */
function awaitingHumanText(p: GoalAwaitingHumanPayload, note?: string): string {
  const web = `Web: /goals/${p.goalId}`;
  if (p.kind === 'review') {
    return `Goal needs review: ${p.title}\n${p.reason}\n${web}`;
  }
  const privileged =
    p.tier === 'T2'
      ? '\nThese checks are privileged (T2): only an operator can approve them, in the web UI or the CLI.'
      : '';
  const head = `Goal waiting for approval of its checks: ${p.title}\n${p.reason}${privileged}\n${web}\n`;
  // With a note, the note carries the one approve command that will work (a weak draft refuses the
  // placeholder one), so the placeholder is left out.
  if (note) return `${head}CLI: ethos goals checks ${p.goalId}\n${note}`;
  return (
    `${head}CLI: ethos goals checks ${p.goalId}, then ethos goals approve ${p.goalId} --rev N --sha <sha8> ` +
    '(`checks` prints the exact line).'
  );
}

/**
 * Wire goal hooks to channel messages. `cards` (optional) posts an approval card for T0/T1 checks;
 * T2, a platform with no card, a failed post and a goal with no `cards` all get `awaitingHumanText`,
 * which carries no buttons. Pinned by apps/ethos/src/__tests__/gateway-goal-notifications.test.ts.
 */
export function registerGoalNotifications(
  hooks: HookRegistry,
  send: (platform: string, chatId: string, text: string) => Promise<void>,
  cards?: GoalApprovalCards,
  logger?: Logger,
): () => void {
  const cleanups: Array<() => void> = [];

  cleanups.push(
    hooks.registerVoid('goal_completed', async (payload) => {
      const origin = parseChannelOrigin(payload.origin);
      if (!origin) return;
      await send(
        origin.platform,
        origin.chatId,
        `Goal completed: ${payload.title}\n${payload.summary || '(no summary)'}`,
      );
    }),
  );

  cleanups.push(
    hooks.registerVoid('goal_failed', async (payload) => {
      const origin = parseChannelOrigin(payload.origin);
      if (!origin) return;
      await send(
        origin.platform,
        origin.chatId,
        `Goal failed: ${payload.title}\n${payload.errorText ?? '(unknown error)'}`,
      );
    }),
  );

  cleanups.push(
    hooks.registerVoid('goal_exhausted', async (payload) => {
      const origin = parseChannelOrigin(payload.origin);
      if (!origin) return;
      const score = payload.verdict ? ` (score: ${payload.verdict.score.toFixed(2)})` : '';
      await send(
        origin.platform,
        origin.chatId,
        `Goal exhausted: ${payload.title}${score}\nBest attempt delivered but did not meet acceptance criteria.`,
      );
    }),
  );

  cleanups.push(
    hooks.registerVoid('goal_awaiting_human', async (payload) => {
      const origin = parseChannelOrigin(payload.origin);
      if (!origin) return;
      const failed = (what: string, err: unknown) =>
        logger?.error(`${what}; sending plain text instead`, {
          goalId: payload.goalId,
          error: err instanceof Error ? err.message : String(err),
        });
      let note: string | undefined;
      if (payload.kind === 'approve_checks') {
        if (cards && payload.tier && payload.tier !== 'T2') {
          try {
            const posted = await cards.postApprovalCard({
              goalId: payload.goalId,
              platform: origin.platform,
              chatId: origin.chatId,
              tier: payload.tier,
            });
            if (posted) return;
          } catch (err) {
            failed('goal approval card failed', err);
          }
        }
        try {
          note = cards?.fallbackNote?.(payload.goalId);
        } catch (err) {
          failed('goal approval note failed', err);
        }
      }
      await send(origin.platform, origin.chatId, awaitingHumanText(payload, note));
    }),
  );

  return () => {
    for (const fn of cleanups) fn();
  };
}

/** Parse a channel-style GoalOrigin ('platform:chatId') into parts, or null for non-channel origins. */
function parseChannelOrigin(origin: GoalOrigin): { platform: string; chatId: string } | null {
  if (origin === 'web' || origin === 'cli') return null;
  const idx = origin.indexOf(':');
  if (idx < 1) return null;
  const platform = origin.slice(0, idx);
  const chatId = origin.slice(idx + 1);
  if (!chatId) return null;
  return { platform, chatId };
}
