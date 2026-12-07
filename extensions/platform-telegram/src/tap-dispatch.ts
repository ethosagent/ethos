// One route for a card family's inline-keyboard tap (`init:`, `msn:`): the adapter's whole job is to
// parse the callback data and hand the host an event; who may tap and what it does is the host's
// (apps/ethos/src/lib/initiative-wiring.ts, apps/ethos/src/lib/mission-wiring.ts). Moved out of
// `index.ts` (size gate) so both families share it. Pinned by ./__tests__/initiative-tap.test.ts and
// ./__tests__/mission-adapter.test.ts.

import {
  INITIATIVE_ACTION_PREFIX,
  MISSION_ACTION_PREFIX,
  parseInitiativeAction,
  parseMissionAction,
} from '@ethosagent/types';
import type { CallbackQueryEvent } from './index';
import type { InitiativeActionEvent } from './initiative-card';
import type { MissionActionEvent } from './mission-card';

/** What every card tap carries beside its parsed fields. */
export interface TapBase {
  /** The tapping Telegram user. The host compares it to `channel_filter.telegram.ownerUserId`; the adapter enforces nothing. */
  userId: string | undefined;
  chatId: string;
  messageId: string;
  /** Dismiss the spinner with an optional toast. If the handler does not call it, the adapter does. */
  answer: (text?: string) => Promise<void>;
  /** A follow-up message in the same chat. Resolves true when it was sent, false when Telegram refused it. */
  reply: (text: string) => Promise<boolean>;
}

export type TapEvent<P> = P & TapBase;

/**
 * Route a callback by prefix to the initiative or mission handler. True when the callback was one
 * of theirs (handled, or answered as unrecognised); false leaves it to the caller's other routes.
 */
export function routeCardTap(
  data: string,
  cq: CallbackQueryEvent,
  handlers: {
    init: ((event: InitiativeActionEvent) => void | Promise<void>) | undefined;
    msn: ((event: MissionActionEvent) => void | Promise<void>) | undefined;
  },
  api: { sendMessage(chatId: number, text: string): Promise<unknown> },
): boolean {
  if (data.startsWith(`${INITIATIVE_ACTION_PREFIX}:`)) {
    dispatchCardTap('initiative', handlers.init, parseInitiativeAction(data), cq, api);
    return true;
  }
  if (data.startsWith(`${MISSION_ACTION_PREFIX}:`)) {
    const action = parseMissionAction(data);
    dispatchCardTap('mission', handlers.msn, action && { action }, cq, api);
    return true;
  }
  return false;
}

/**
 * Run `handler` for a parsed tap. A payload that does not parse, or no handler, is answered with a
 * short toast; a failing handler never leaves the spinner turning.
 */
export function dispatchCardTap<P extends object>(
  label: string,
  handler: ((event: TapEvent<P>) => void | Promise<void>) | undefined,
  parsed: P | null,
  cq: CallbackQueryEvent,
  api: { sendMessage(chatId: number, text: string): Promise<unknown> },
): void {
  if (!parsed || !handler) {
    void cq.answer(parsed ? `No ${label} handler registered.` : 'Unrecognised button.');
    return;
  }
  let answered = false;
  const event: TapEvent<P> = {
    ...parsed,
    userId: cq.userId,
    chatId: cq.chatId,
    messageId: cq.messageId,
    answer: async (text) => {
      answered = true;
      await cq.answer(text);
    },
    reply: async (text) => {
      try {
        await api.sendMessage(Number(cq.chatId), text);
        return true;
      } catch {
        return false;
      }
    },
  };
  void (async () => {
    try {
      await handler(event);
    } catch {
      // A failing handler must not leave the spinner turning.
    }
    if (!answered) await cq.answer();
  })();
}
