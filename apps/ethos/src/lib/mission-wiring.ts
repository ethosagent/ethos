import type {
  InitiativeDigest,
  MissionActor,
  MissionCard,
  MissionCardAction,
} from '@ethosagent/types';
import {
  buildMissionCard,
  type MissionCardInput,
  type MissionsRuntime,
  type QuestionDelivery,
  type SendQuestionCard,
  undoRefusal,
} from '@ethosagent/wiring';
import { missionsForTaps } from './mission-tick';

// The app layer's half of the mission cards (plan missions, Task 2.6a). The adapters
// (`platform-slack`, `platform-telegram`, `platform-discord`) parse a tap with
// `parseMissionAction` (the one codec in `@ethosagent/types`) and hand it here; this module owns WHO may tap and WHAT it does:
//
//  - Who: only `channel_filter.<platform>.ownerUserId`, the same rule the initiative buttons and the
//    outbox use. Anyone else gets a short refusal, and answer and skip taps leave an audit row
//    (`MissionDecisionService.recordRefusedTap`). Nothing else changes. Pinned by
//    mission-wiring.test.ts, 'non-owner tap refused'.
//  - What: an answer or skip is `MissionsRuntime.answerQuestion` (the one function the web and the
//    CLI also call), pause is `MissionsRuntime.transition`, undo is `MissionsRuntime.undoAction`,
//    all as the actor `owner:<platform>:<userId>`.
//
// Slack, Telegram and Discord (buttons) expose `onMissionAction` and `sendMissionCard` (Task 2.6b),
// so `wireMissionAdapters` registers on them and a question reaches those chats as a button card.
// Limitations: stale card buttons are not edited after an answer (a replay is safe: the question
// answers `already_answered`); with several Slack workspaces one `ownerUserId` per platform
// applies, as for the initiative buttons.
// WhatsApp and email have no button surface: `Gateway` sends them `questionText`, which names
// `ethos missions answer` and the web page. Pinned by mission-wiring-platforms.test.ts (every
// adapter's tap goes through this one handler) and the adapters' own mission tests.

/** What an adapter hands over, normalised: `say` is the short answer only the tapper sees. */
export interface MissionTap {
  action: MissionCardAction;
  userId: string | undefined;
  say(text: string): Promise<void>;
}

export interface MissionTapDeps {
  missions: Pick<
    MissionsRuntime,
    'answerQuestion' | 'recordRefusedTap' | 'undoAction' | 'transition' | 'open'
  >;
  /** `channel_filter.<platform>.ownerUserId`. */
  ownerTarget(platform: string): string | undefined;
}

const ANSWER_FAILED: Readonly<Record<string, string>> = {
  already_answered: 'That was already answered.',
  question_not_found: 'That question is gone.',
  bad_option: 'That option is not on this question.',
  same_as_default: 'That is what was already chosen.',
  mission_stopped: 'That mission has stopped.',
  mission_ended: 'That mission has ended.',
  web_only: 'That is too long to approve here. Open Missions on the web to read it and approve.',
};

/** Builds the tap handler; the platform is the adapter's own, never read from the payload. */
export function createMissionTapHandler(
  deps: MissionTapDeps,
): (platform: string, tap: MissionTap) => Promise<void> {
  return async (platform, tap) => {
    const owner = deps.ownerTarget(platform);
    const { action } = tap;
    // An empty owner id or user id is no identity: refuse it like any other non-owner.
    if (!owner || !tap.userId || tap.userId !== owner) {
      // answer and skip name a question, pause names a mission; an undo names a ledger row only.
      if (action.verb !== 'undo') {
        const on =
          action.verb === 'pause' ? { missionId: action.target } : { questionId: action.target };
        await deps.missions
          .recordRefusedTap({ ...on, platform, userId: tap.userId })
          .catch(() => undefined);
      }
      await tap.say('Only the owner can decide this.');
      return;
    }
    const actor = `owner:${platform}:${tap.userId}` as MissionActor;
    try {
      await apply(deps, actor, tap);
    } catch {
      await tap.say('That did not work. Open the mission in Ethos to finish it.');
    }
  };
}

async function apply(deps: MissionTapDeps, actor: MissionActor, tap: MissionTap): Promise<void> {
  const { action } = tap;
  const busy = 'Ethos is busy right now. Tap again in a moment.';
  switch (action.verb) {
    case 'answer':
    case 'skip': {
      const r = await deps.missions.answerQuestion({
        questionId: action.target,
        option: action.verb === 'skip' ? 'skip' : action.option,
        actor,
      });
      if (r === null) return tap.say(busy);
      if (!r.ok) return tap.say(ANSWER_FAILED[r.code] ?? `Could not record that (${r.code}).`);
      return tap.say(r.kind === 'skipped' ? 'Skipped.' : `Got it: ${r.label ?? 'answered'}.`);
    }
    case 'pause': {
      // A second tap, or a tap after the mission ended, is not a failure: say what state it is in.
      // The transition below still throws on a move the machine refuses (caught by the caller).
      const state = (await deps.missions.open()).view.getMission(action.target)?.state;
      if (state === 'paused') return tap.say('Already paused.');
      if (state === 'ended') return tap.say('That mission has ended.');
      if (state === 'stopped') return tap.say('That mission has stopped.');
      const moved = await deps.missions.transition(
        action.target,
        { state: 'paused', pausedReason: { code: 'owner_paused', message: 'paused from a card' } },
        actor,
      );
      return tap.say(moved === null ? busy : 'Paused.');
    }
    case 'undo': {
      // A card built with the FYI id targets the FYI: the override row is written (and the ledger
      // action undone) by `decide`. A bare ledger id is not an event, so it falls through.
      const fyi = await deps.missions.answerQuestion({
        questionId: action.target,
        option: 'undo',
        actor,
      });
      if (fyi === null) return tap.say(busy);
      if (fyi.ok) return tap.say('Undone.');
      if (fyi.code !== 'question_not_found') {
        return tap.say(ANSWER_FAILED[fyi.code] ?? `Could not undo that (${fyi.code}).`);
      }
      const r = await deps.missions.undoAction(action.target, actor);
      if (r === null) return tap.say(busy);
      // The ledger's refusal in a plain sentence (`undoRefusal`, the same words the CLI and web use).
      return tap.say(r.ok ? 'Undone.' : undoRefusal(r.code).message);
    }
  }
}

interface MissionCapableAdapter {
  id: string;
  onMissionAction(
    handler: (event: {
      action: MissionCardAction;
      userId: string | undefined;
      reply: (text: string) => Promise<boolean>;
      answer?: (text?: string) => Promise<void>;
    }) => void | Promise<void>,
  ): void;
}

const isMissionCapable = <T extends { id: string }>(a: T): a is T & MissionCapableAdapter =>
  typeof (a as Partial<MissionCapableAdapter>).onMissionAction === 'function';

/** Registers the handler on every adapter that renders mission buttons; returns how many. */
export function wireMissionAdapters(
  handler: (platform: string, tap: MissionTap) => Promise<void>,
  adapters: Iterable<{ id: string }>,
): number {
  let wired = 0;
  for (const adapter of adapters) {
    if (!isMissionCapable(adapter)) continue;
    const platform = adapter.id.split(':')[0] ?? adapter.id;
    adapter.onMissionAction((e) =>
      handler(platform, {
        action: e.action,
        userId: e.userId,
        say: async (text) => {
          if (e.answer) await e.answer(text);
          else await e.reply(text);
        },
      }),
    );
    wired++;
  }
  return wired;
}

/** A question or FYI as the gateway's card input (structurally the same fields). */
export function cardOf(delivery: QuestionDelivery): MissionCard {
  const input: MissionCardInput =
    delivery.kind === 'question'
      ? { ...delivery }
      : {
          kind: 'fyi',
          missionId: delivery.missionId,
          title: delivery.title,
          text: delivery.text,
          decided: delivery.decided,
          ...(delivery.reasoning !== undefined ? { reasoning: delivery.reasoning } : {}),
          ...(delivery.undoActionId !== undefined ? { undoActionId: delivery.undoActionId } : {}),
          fyiId: delivery.fyiId,
        };
  return buildMissionCard(input);
}

/** What `Gateway.notifyTrackedOutcome` offers the card send. Structural, like `DigestGateway`. */
export interface MissionCardGateway {
  notifyTrackedOutcome(
    target: { platform: string; chatId: string; botKey?: string },
    text: string,
    extra?: { initiativeDigest?: InitiativeDigest; missionCard?: MissionCard },
  ): Promise<'confirmed' | 'held' | 'owed' | 'failed'>;
  listAdapters(): ReadonlyArray<{ id: string }>;
}

/**
 * The runtime the taps act on, resolved per tap (`missionsForTaps`: the loop host's, else the one a
 * tick built). With none, an answer throws (the handler tells the tapper to open Ethos) and a refused
 * tap's audit row is skipped.
 */
export function lazyMissionsForTaps(
  get: () => Promise<MissionsRuntime | null> = missionsForTaps,
): MissionTapDeps['missions'] {
  const need = async (): Promise<MissionsRuntime> => {
    const m = await get();
    if (m === null) throw new Error('missions_unavailable');
    return m;
  };
  return {
    answerQuestion: async (i) => (await need()).answerQuestion(i),
    recordRefusedTap: async (i) => {
      await (await get())?.recordRefusedTap(i);
    },
    undoAction: async (id, actor) => (await need()).undoAction(id, actor),
    open: async () => (await need()).open(),
    transition: async (id, change, actor, extra) =>
      (await need()).transition(id, change, actor, extra),
  };
}

/**
 * The question card sender (`MissionsRuntime.setQuestionCardSender`): `Gateway.notifyTrackedOutcome`
 * with the card, so a card-capable adapter renders its buttons and every other adapter, a held
 * notice and a ledger redelivery send the text. With more than one bot on the platform the bot is
 * ambiguous and the send is refused rather than going out as the wrong bot.
 */
export function createQuestionCardSender(gateway: MissionCardGateway): SendQuestionCard {
  return async (target, delivery, text) => {
    const ids = [
      ...new Set(
        gateway
          .listAdapters()
          .map((a) => a.id)
          .filter((id) => id === target.platform || id.startsWith(`${target.platform}:`)),
      ),
    ];
    const only = ids[0];
    if (only === undefined || ids.length > 1) return false;
    const colon = only.indexOf(':');
    const botKey = colon > 0 ? only.slice(colon + 1) : undefined;
    const outcome = await gateway.notifyTrackedOutcome(
      { ...target, ...(botKey ? { botKey } : {}) },
      text,
      { missionCard: cardOf(delivery) },
    );
    return outcome === 'confirmed' ? true : outcome === 'failed' ? false : outcome;
  };
}
