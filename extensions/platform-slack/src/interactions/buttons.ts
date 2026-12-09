// Bolt `block_actions` registrations for the approval, initiative and clarify buttons, moved out of
// `SlackAdapter.start` (size gate; no behaviour change except the new `init:` route). Each handler
// is read through a getter, so a click with no handler wired is a harmless no-op.

import type { ApprovalDecisionEvent } from '@ethosagent/types';
import type { App } from '@slack/bolt';
import { APPROVE_ACTION_ID, DENY_ACTION_ID } from '../blocks/approval';
import {
  CLARIFY_ANSWER_ACTION_ID,
  CLARIFY_CANCEL_ACTION_ID,
  CLARIFY_CHOICE_ACTION_ID,
} from '../blocks/clarify';
import { type ApprovalActionPayload, handleApprovalAction } from './actions';
import { type ClarifyActionEvent, type ClarifyActionPayload, handleClarifyAction } from './clarify';
import { type InitiativeActionEvent, toInitiativeAction } from './initiative';
import { type MissionActionEvent, toMissionAction } from './mission';

export interface ButtonHandlers {
  approval(): ((event: ApprovalDecisionEvent) => void) | undefined;
  clarify(): ((event: ClarifyActionEvent) => void) | undefined;
  initiative(): ((event: InitiativeActionEvent) => void | Promise<void>) | undefined;
  mission(): ((event: MissionActionEvent) => void | Promise<void>) | undefined;
}

/**
 * `ack()` is the one call we can't reason about: a Bolt/Slack API change could make it throw
 * synchronously, not just reject. Wrap the invocation itself so a bad ack can never escape the
 * handler and poison Bolt's event loop; the decision proceeds regardless.
 */
async function ackBestEffort(ack: unknown): Promise<void> {
  if (typeof ack !== 'function') return;
  try {
    await (ack as () => Promise<void>)();
  } catch {
    // best-effort ack
  }
}

/** The fields every card tap (`init:`, `msn:`) is parsed from. */
interface TapPayload {
  actionId: string;
  userId: string;
  channelId: string;
  messageTs: string;
}

/**
 * One `block_actions` route for a card family: ack first, probe the payload defensively, parse it
 * with the family's own codec, and hand the event to the host's handler. The ephemeral `reply`
 * is seen by the tapper only. A failing handler must not poison Bolt's event loop.
 */
function registerTapAction<E>(
  app: App,
  client: App['client'],
  pattern: RegExp,
  getHandler: () => ((event: E) => void | Promise<void>) | undefined,
  toEvent: (p: TapPayload, reply: (text: string) => Promise<boolean>) => E | null,
): void {
  app.action(pattern, async (raw: unknown): Promise<void> => {
    const evt = (raw ?? {}) as {
      ack?: unknown;
      body?: { user?: { id?: string }; channel?: { id?: string }; message?: { ts?: string } };
      action?: { action_id?: string };
    };
    await ackBestEffort(evt.ack);
    const handler = getHandler();
    const body = evt.body;
    if (!handler || typeof body !== 'object' || body === null) return;
    const channelId = body.channel?.id ?? '';
    const userId = body.user?.id ?? '';
    const event = toEvent(
      {
        actionId: evt.action?.action_id ?? '',
        userId,
        channelId,
        messageTs: body.message?.ts ?? '',
      },
      async (text) => {
        if (!channelId) return false;
        try {
          await client.chat.postEphemeral({ channel: channelId, user: userId, text });
          return true;
        } catch {
          return false;
        }
      },
    );
    if (!event) return;
    try {
      await handler(event);
    } catch {
      // A failing handler must not poison Bolt's event loop.
    }
  });
}

export function registerButtonActions(app: App, client: App['client'], h: ButtonHandlers): void {
  // Approval-card button clicks. Bolt delivers `block_actions` events here;
  // we parse the raw payload down to the fields `handleApprovalAction`
  // needs and let it route to the coordinator's decision handler. Registered
  // unconditionally — a click with no handler wired is a harmless no-op.
  //
  // Slack is the one thing we don't control: a malformed payload or Bolt
  // API drift must not throw inside the event loop. We defensively probe
  // the shape before dereferencing, ack when we can, and bail otherwise.
  const onApprovalButton = async (raw: unknown): Promise<void> => {
    const evt = (raw ?? {}) as {
      ack?: unknown;
      body?: { user?: { id?: string }; channel?: { id?: string }; message?: { ts?: string } };
      action?: { action_id?: string; value?: string };
    };
    await ackBestEffort(evt.ack);
    const handler = h.approval();
    if (!handler) return;
    const body = evt.body;
    const action = evt.action;
    if (typeof body !== 'object' || body === null || typeof action !== 'object' || action === null)
      return;
    const payload: ApprovalActionPayload = {
      actionId: action.action_id ?? '',
      approvalId: action.value ?? '',
      userId: body.user?.id ?? '',
      channelId: body.channel?.id ?? '',
      messageTs: body.message?.ts ?? '',
    };
    await handleApprovalAction(payload, { onDecision: async (event) => handler(event) });
  };
  app.action(APPROVE_ACTION_ID, onApprovalButton);
  app.action(DENY_ACTION_ID, onApprovalButton);
  // Initiative digest / brief buttons: `action_id` is `init:<verb>:<target>`. Same defensive
  // shape as the approval handler; whose tap counts is the wiring's call, not the adapter's.
  registerTapAction(app, client, /^init:/, h.initiative, toInitiativeAction);
  // Mission cards: `action_id` is `msn:<verb>:<target>[:<option>]` (`parseMissionAction`). Same
  // shape; the owner check is the host's (apps/ethos/src/lib/mission-wiring.ts).
  registerTapAction(app, client, /^msn:/, h.mission, toMissionAction);

  // Clarify-card button clicks. Bolt delivers `block_actions` events here
  // for the choice/cancel/answer buttons; we narrow the raw payload to
  // `ClarifyActionPayload` and let the pure handler route it. Same shape as
  // the approval handler — defensively probe the payload before dereferencing
  // and ack as the very first thing.
  const onClarifyButton = async (raw: unknown): Promise<void> => {
    const evt = (raw ?? {}) as {
      ack?: unknown;
      body?: {
        user?: { id?: string };
        channel?: { id?: string };
        message?: { ts?: string };
        trigger_id?: string;
        /** Present for App Home / modal-triggered block_actions; absent for
         *  channel-message clicks. We use it to detect the Home tab path. */
        view?: { type?: string };
      };
      action?: { action_id?: string; value?: string };
    };
    await ackBestEffort(evt.ack);
    const handler = h.clarify();
    if (!handler) return;
    const body = evt.body;
    const action = evt.action;
    if (typeof body !== 'object' || body === null || typeof action !== 'object' || action === null)
      return;
    // App Home payloads omit `body.channel` and `body.message` entirely
    // (the click happened on a view, not a channel message). Detect this
    // so the surface can relax its channel/messageTs cross-tenant gate
    // for Home — a Home view is per-user, so cross-message replay isn't
    // a risk; the gate's purpose doesn't apply.
    const fromHome = body.view?.type === 'home' || !body.channel;
    const payload: ClarifyActionPayload = {
      actionId: action.action_id ?? '',
      value: action.value ?? '',
      userId: body.user?.id ?? '',
      channelId: body.channel?.id ?? '',
      messageTs: body.message?.ts ?? '',
      triggerId: body.trigger_id ?? '',
      fromHome,
    };
    await handleClarifyAction(payload, { onAction: async (e) => handler(e) });
  };
  app.action(CLARIFY_CHOICE_ACTION_ID, onClarifyButton);
  app.action(CLARIFY_CANCEL_ACTION_ID, onClarifyButton);
  app.action(CLARIFY_ANSWER_ACTION_ID, onClarifyButton);
}
