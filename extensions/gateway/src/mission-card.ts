// Mission cards (plan missions, Task 2.6c): the platform-neutral card model, the typed button
// payloads, and the ports a channel adapter and the host wire against. Pure data and functions:
// no runner import, no store, no gateway state.
//
// A button carries `msn:<verb>:<target>[:<option>]` and nothing else. `<target>` is a question,
// mission or ledger-row id (`TARGET`), never text a model wrote; an answer carries the INDEX of an
// option on the stored question, so what a tap decides is read back from the question, not from
// the payload. An id that cannot be encoded gets no button (never a truncated id).
//
// LIMITS, stated plainly. Nothing here checks who tapped: an adapter parses a tap and the host
// decides (`MissionCardTapPort`, below). That owner check is Task 2.6a's wiring
// (apps/ethos/src/lib/mission-wiring.ts, pinned there by mission-wiring.test.ts); until it lands a
// card tap is wired to nothing. The Slack and Telegram renderers cannot import this file (adapters
// do not depend on the gateway), so each keeps a structural copy of the model and the payload
// parser; `mission-card.test.ts` in each package pins the same wire strings, which is what keeps
// the three in step.

import type { DeliveryResult, PlatformAdapter } from '@ethosagent/types';

export const MISSION_ACTION_PREFIX = 'msn';

/** A question, mission or ledger-row id. No colon, so a fixed split is exact. */
const TARGET = /^[A-Za-z0-9._-]{1,64}$/;
/** An option index on the stored question. One digit: a card shows at most `MAX_OPTIONS`. */
export const MAX_OPTIONS = 4;
const OPTION = /^[0-9]$/;

export type MissionCardAction =
  | { verb: 'answer'; target: string; option: number }
  | { verb: 'skip'; target: string }
  | { verb: 'pause'; target: string }
  | { verb: 'undo'; target: string };

export type MissionActionVerb = MissionCardAction['verb'];

/** Null when the id cannot be encoded as a button payload. */
export function missionActionId(a: MissionCardAction): string | null {
  if (!TARGET.test(a.target)) return null;
  if (a.verb === 'answer') {
    return Number.isInteger(a.option) && a.option >= 0 && a.option < MAX_OPTIONS
      ? `${MISSION_ACTION_PREFIX}:answer:${a.target}:${a.option}`
      : null;
  }
  return `${MISSION_ACTION_PREFIX}:${a.verb}:${a.target}`;
}

/** Null for anything that is not a well-formed payload; a malformed tap is dropped, never thrown. */
export function parseMissionAction(data: string): MissionCardAction | null {
  const p = data.split(':');
  if (p[0] !== MISSION_ACTION_PREFIX) return null;
  const [, verb, target, option] = p;
  if (target === undefined || !TARGET.test(target)) return null;
  if (verb === 'answer') {
    if (p.length !== 4 || option === undefined || !OPTION.test(option)) return null;
    const n = Number(option);
    return n < MAX_OPTIONS ? { verb, target, option: n } : null;
  }
  if (p.length !== 3) return null;
  if (verb === 'skip' || verb === 'pause' || verb === 'undo') return { verb, target };
  return null;
}

export type MissionCardKind = 'question' | 'fyi' | 'report' | 'milestone';

export interface MissionCardButton {
  label: string;
  /** The encoded payload (`missionActionId`). */
  actionId: string;
  style?: 'primary';
}

/** What a renderer draws. Every string is already clipped; escaping is the renderer's job. */
export interface MissionCard {
  kind: MissionCardKind;
  missionId: string;
  title: string;
  headline: string;
  body: string[];
  footer?: string;
  buttons: MissionCardButton[];
}

/** What the host knows when it wants a card. Built from stored rows by the caller (2.6a). */
export type MissionCardInput =
  | {
      kind: 'question';
      missionId: string;
      title: string;
      questionId: string;
      text: string;
      options: Array<{ label: string }>;
      /** Index into `options` of the suggested answer. */
      recommended?: number;
      /** The item that is parked while the question is open. */
      parkedItem?: string;
    }
  | {
      kind: 'fyi';
      missionId: string;
      title: string;
      /** What was asked. */
      text: string;
      /** What was chosen. */
      decided: string;
      reasoning?: string;
      /** The ledger row an Undo reverses; no Undo button without it. */
      undoActionId?: string;
    }
  | {
      kind: 'report';
      missionId: string;
      title: string;
      headline: string;
      lines: string[];
    }
  | { kind: 'milestone'; missionId: string; title: string; text: string };

const TITLE_MAX = 80;
const LINE_MAX = 300;
const LABEL_MAX = 40;
const MAX_LINES = 8;

const clip = (s: string, max: number): string => {
  const flat = s.replace(/\p{Cc}+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function button(label: string, a: MissionCardAction, style?: 'primary'): MissionCardButton | null {
  const actionId = missionActionId(a);
  return actionId === null
    ? null
    : { label: clip(label, LABEL_MAX), actionId, ...(style ? { style } : {}) };
}

const compact = (bs: Array<MissionCardButton | null>): MissionCardButton[] =>
  bs.filter((b): b is MissionCardButton => b !== null);

export function buildMissionCard(input: MissionCardInput): MissionCard {
  const title = clip(input.title, TITLE_MAX);
  const base = { missionId: input.missionId, title };
  const pause = button('Pause mission', { verb: 'pause', target: input.missionId });
  switch (input.kind) {
    case 'question': {
      const options = input.options.slice(0, MAX_OPTIONS);
      return {
        ...base,
        kind: 'question',
        headline: `A question about ${title}`,
        body: [
          clip(input.text, LINE_MAX),
          ...(input.parkedItem
            ? [`Waiting on this: ${clip(input.parkedItem, LINE_MAX)}. The rest keeps going.`]
            : []),
        ],
        buttons: compact([
          ...options.map((o, i) =>
            button(
              o.label,
              { verb: 'answer', target: input.questionId, option: i },
              i === input.recommended ? 'primary' : undefined,
            ),
          ),
          button('Skip', { verb: 'skip', target: input.questionId }),
          pause,
        ]),
      };
    }
    case 'fyi':
      return {
        ...base,
        kind: 'fyi',
        headline: `Decided for you on ${title}`,
        body: [
          clip(input.text, LINE_MAX),
          `Chose: ${clip(input.decided, LINE_MAX)}`,
          ...(input.reasoning ? [`Why: ${clip(input.reasoning, LINE_MAX)}`] : []),
        ],
        footer: 'You can undo this.',
        buttons: compact([
          input.undoActionId ? button('Undo', { verb: 'undo', target: input.undoActionId }) : null,
          pause,
        ]),
      };
    case 'report':
      return {
        ...base,
        kind: 'report',
        headline: clip(input.headline, LINE_MAX),
        body: input.lines.slice(0, MAX_LINES).map((l) => clip(l, LINE_MAX)),
        buttons: compact([pause]),
      };
    case 'milestone':
      return {
        ...base,
        kind: 'milestone',
        headline: `${title}: milestone reached`,
        body: [clip(input.text, LINE_MAX)],
        buttons: compact([pause]),
      };
  }
}

/**
 * The plain text the delivery ledger holds and an adapter sends when it cannot build the card.
 * Buttons that need a person to use them are named, so a text-only channel loses nothing.
 */
export function missionCardText(c: MissionCard): string {
  const lines = [c.headline, ...c.body];
  if (c.footer) lines.push(c.footer);
  if (c.buttons.length > 0) lines.push(`Options: ${c.buttons.map((b) => b.label).join(' / ')}`);
  return lines.join('\n');
}

/**
 * The optional card surface of an adapter. Structural, like `InitiativeCardAdapter`, so the
 * channel adapter contract in `@ethosagent/types` is unchanged. `fallback.text` is
 * `missionCardText(card)`.
 */
export interface MissionCardAdapter {
  sendMissionCard(
    chatId: string,
    card: MissionCard,
    fallback: { text: string; threadId?: string },
  ): Promise<DeliveryResult>;
}

export const isMissionCardAdapter = (
  a: PlatformAdapter,
): a is PlatformAdapter & MissionCardAdapter =>
  typeof (a as Partial<MissionCardAdapter>).sendMissionCard === 'function';

/** A tap, as the host receives it from any adapter. `userId` is the platform's own id for the tapper. */
export interface MissionCardTap {
  platform: string;
  userId: string | undefined;
  chatId: string;
  action: MissionCardAction;
}

export type MissionCardTapResult = { ok: true; note?: string } | { ok: false; reason: string };

/** What the host implements (2.6a). Defined here only; no implementation exists yet. */
export interface MissionCardTapPort {
  onTap(tap: MissionCardTap): Promise<MissionCardTapResult>;
}
