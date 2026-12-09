import {
  type DecideInput,
  type DecideResult,
  type FyiSummary,
  isOwnerActor,
  type MissionActionLedger,
  type MissionAudit,
  MissionDecisionService,
  type MissionNotify,
  type MissionStateMachine,
  MissionVersions,
  type MissionVersionsDeps,
  type OpenQuestion,
  parseMissionOwnerChannel,
  type QuestionDelivery,
  unpauseClass,
} from '@ethosagent/mission-runner';
import type {
  Constitution,
  Mission,
  MissionActionClass,
  MissionActionState,
  MissionActor,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { tickLockState } from './mission-tick-lock';

// The questions half of Task 2.6a, composed (plan missions): the `MissionDecisionService` the web,
// the CLI and a card tap all call, and the `MissionVersions` the runner ticks. Kept out of
// compose-missions.ts (size limit); that file calls `buildQuestionParts` once per opened ledger.

/** Sends a question or FYI card to one external owner chat. The host binds it (`sendQuestionCard`). */
export type SendQuestionCard = (
  target: { platform: string; chatId: string },
  delivery: QuestionDelivery,
  fallbackText: string,
) => Promise<boolean | 'held' | 'owed'>;

/** The `undo` ledger row a successful `undoAction` created (the wire shape of `missions.undo`). */
export interface UndoneAction {
  id: string;
  class: MissionActionClass;
  parentActionId: string | null;
  state: MissionActionState;
}

export interface QuestionPartsDeps {
  view: MissionStoreNoUpdate;
  audit: MissionAudit;
  machine: MissionStateMachine;
  constitution: () => Promise<Constitution>;
  ledger: Pick<MissionActionLedger, 'undo'>;
  /** One write transaction on the store handle the audit appends to (`MissionStore.atomic`). */
  atomic: <T>(fn: () => T) => T;
  /** The owner channel of a mission's saved charter; `null` when it cannot be read. */
  ownerChannelOf: (missionId: string) => Promise<string | null>;
  notify: () => MissionNotify | undefined;
  sendCard: () => SendQuestionCard | undefined;
  /** Writes the pre-mortem every version after v0 needs (`compose-missions-think.ts`); absent, such a version never locks. */
  premortem?: MissionVersionsDeps['premortem'];
  /** Runs a locked version's aggregate check for `achieve`; absent, no version is ever achieved. */
  verifier?: MissionVersionsDeps['verifier'];
}

const FENCED = new Set(['slack', 'telegram', 'discord', 'whatsapp', 'email']);

/**
 * Text a model or the charter wrote (a command, a title, an option label) must not become markup
 * in the chat it is sent to: a Slack mention or link, a Telegram link or spoiler. It goes in a
 * code block with a fence inside it defused. Slack's `&`, `<` and `>` are NOT escaped here:
 * every Slack send path (`SlackAdapter.send`, and `postBlocks` for the alt text) runs the text
 * through `toNativeMarkdown` (extensions/platform-slack/src/format.ts), which escapes them once,
 * code blocks included; a second escape here would show as `&amp;lt;`. Telegram's own send escapes HTML and keeps code spans out of the markdown pass
 * (`extensions/platform-telegram/src/format.ts`, `markdownToTelegramHtml`). Discord, WhatsApp
 * (monospace, no `*bold*` or `_italic_` inside it) and email (`toNativeMarkdown` renders a fence as
 * a `<pre>` with its body HTML-escaped, extensions/platform-email/src/format.ts) get the same fence.
 * Pinned by `compose-missions-questions.test.ts`, "markup in the text is neutralised", and
 * `__tests__/mission-card-platforms.test.ts`, "the text fallback is escaped per platform".
 */
function fenced(platform: string | undefined, text: string): string {
  if (platform === undefined || !FENCED.has(platform)) return text;
  const fence = '`'.repeat(3);
  return `${fence}\n${text.replaceAll(fence, "'''")}\n${fence}`;
}

/** What a text-only channel is sent. No tap works on it, so it names where to answer (the CLI and the web page). */
export function questionText(d: QuestionDelivery, platform?: string): string {
  if (d.kind === 'question') {
    const hidden = new Set(d.hideOptions ?? []);
    const opts = d.options
      .flatMap((o, i) => (hidden.has(i) ? [] : [`${i}: ${o.label}`]))
      .join(' / ');
    const body = [
      `A question about ${d.title}`,
      d.text,
      ...(d.parkedItem ? [`Waiting on this: ${d.parkedItem}. The rest keeps going.`] : []),
      `Options: ${opts}`,
    ].join('\n');
    return [
      fenced(platform, body),
      ...(hidden.size > 0
        ? [
            'This is too long to approve in chat: read all of it and approve on the web page (Missions).',
          ]
        : []),
      `Answer: ethos missions answer ${d.missionId} ${d.questionId} <option number | skip>, or on the web page (Missions). To read it all: ethos missions questions ${d.missionId}`,
    ].join('\n');
  }
  return [
    fenced(platform, `Decided for you on ${d.title}\n${d.text}\nChose: ${d.decided}`),
    `To change it: ethos missions answer ${d.missionId} ${d.fyiId} <option number | undo>, or on the web page (Missions).`,
  ].join('\n');
}

/**
 * Delivery to the owner channel: `local` needs nothing (the web mission page, `ethos missions questions`
 * and `ethos missions show` list open questions), an external chat gets the card through `sendCard`, or
 * the text through the report notifier. A send that fails or has no sender is not retried here: the
 * question is stored, and `MissionDecisionService.deliver` is best effort by contract.
 */
export function createQuestionDelivery(d: QuestionPartsDeps) {
  return async (mission: Mission, delivery: QuestionDelivery): Promise<void> => {
    const raw = await d.ownerChannelOf(mission.id);
    const channel = parseMissionOwnerChannel(raw ?? 'local');
    if (channel === null || channel.kind === 'local') return;
    const target = { platform: channel.platform, chatId: channel.chatId };
    const text = questionText(delivery, channel.platform);
    const sendCard = d.sendCard();
    if (sendCard !== undefined) {
      await sendCard(target, delivery, text);
      return;
    }
    await d.notify()?.(target, text);
  };
}

export function buildQuestionParts(d: QuestionPartsDeps) {
  const questions = new MissionDecisionService({
    store: d.view,
    audit: d.audit,
    machine: d.machine,
    constitution: d.constitution,
    atomic: d.atomic,
    undo: async (actionId: string, actor: MissionActor) => {
      const r = await d.ledger.undo(actionId, actor);
      return r.ok ? { ok: true } : { ok: false, code: r.code };
    },
    deliver: createQuestionDelivery(d),
  });
  const versions = new MissionVersions({
    store: d.view,
    audit: d.audit,
    questions,
    constitution: d.constitution,
    atomic: d.atomic,
    tickLock: tickLockState,
    ...(d.premortem ? { premortem: d.premortem } : {}),
    ...(d.verifier ? { verifier: d.verifier } : {}),
  });
  return { questions, versions };
}

type Locked<T> = { held: true; value: T } | { held: false };

export interface QuestionMethodsDeps {
  guarded<T>(fn: () => Promise<T>): Promise<T>;
  disposed(): boolean;
  inert(): Promise<boolean>;
  /** The mission write lock; `held: false` when it stayed busy. */
  locked<T>(fn: () => Promise<T>): Promise<Locked<T>>;
  build(): {
    questions: MissionDecisionService;
    act: { ledger: Pick<MissionActionLedger, 'undo' | 'redo'> };
    view: MissionStoreNoUpdate;
    audit: MissionAudit;
  };
  refusals: {
    disabled: { code: string; message: string };
    disposed: { code: string; message: string };
  };
  /** `MissionsRuntime.landNow`: run after the owner's "Land" on `land_yolo_accepted`, with the lock released. */
  landNow?: (missionId: string) => Promise<unknown>;
}

/** The mission to land at once when `input` was the owner's "Land" (option 0) on a `land_yolo_accepted` question. */
function landAfter(view: MissionStoreNoUpdate, input: DecideInput): string | undefined {
  if (input.option !== 0) return undefined;
  const q = view.getEvent(input.questionId);
  if (q === null || q.kind !== 'question') return undefined;
  try {
    const key: unknown = Reflect.get(JSON.parse(q.payloadJson) ?? {}, 'key');
    return typeof key === 'string' && key.startsWith('land_yolo_accepted:')
      ? q.missionId
      : undefined;
  } catch {
    return undefined; // An unreadable payload is not a land question.
  }
}

/**
 * The surface-facing question methods of `MissionsRuntime` (`openQuestions`, `answerQuestion`,
 * `recordRefusedTap`, `undoAction`). Reads never open a ledger that does not exist; writes run under
 * the mission write lock like `decideIdea`. Pinned by `compose-missions-questions.test.ts`.
 */
export function questionMethods(d: QuestionMethodsDeps) {
  const notDisposed = (): void => {
    if (d.disposed())
      throw new Error(`${d.refusals.disposed.code}: ${d.refusals.disposed.message}`);
  };
  const live = async (): Promise<void> => {
    notDisposed();
    if (await d.inert()) {
      throw new Error(`${d.refusals.disabled.code}: ${d.refusals.disabled.message}`);
    }
  };
  return {
    openQuestions: (missionId: string): Promise<OpenQuestion[]> =>
      d.guarded(async () => {
        notDisposed();
        if (await d.inert()) return [];
        return d.build().questions.open(missionId);
      }),
    recentFyis: (missionId: string): Promise<FyiSummary[]> =>
      d.guarded(async () => {
        notDisposed();
        if (await d.inert()) return [];
        return d.build().questions.recentFyis(missionId);
      }),
    answerQuestion: (input: DecideInput): Promise<DecideResult | null> =>
      d.guarded(async () => {
        await live();
        const done = await d.locked(async () => d.build().questions.decide(input));
        if (!done.held) return null;
        // The owner's "Land" lands now (plan A3/D1), not at the next tick; `landNow` takes the lock itself.
        const land = done.value.ok ? landAfter(d.build().view, input) : undefined;
        if (land !== undefined && d.landNow !== undefined)
          void d.landNow(land).catch(() => undefined);
        return done.value;
      }),
    recordRefusedTap: (input: {
      questionId?: string;
      missionId?: string;
      platform: string;
      userId: string | undefined;
    }): Promise<void> =>
      d.guarded(async () => {
        if (d.disposed() || (await d.inert())) return;
        await d.locked(async () => d.build().questions.recordRefusedTap(input));
      }),
    undoAction: (
      actionId: string,
      actor: MissionActor,
      via?: { keyId: string },
    ): Promise<{ ok: true; action: UndoneAction } | { ok: false; code: string } | null> =>
      d.guarded(async () => {
        await live();
        // Enforcer of "only an owner undoes": here and in `MissionActionLedger.undo`.
        if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' } as const;
        const done = await d.locked(async () => {
          const r = await d.build().act.ledger.undo(actionId, actor, via);
          return r.ok
            ? ({
                ok: true,
                action: {
                  id: r.undo.id,
                  class: r.undo.actionClass,
                  parentActionId: r.undo.parentActionId,
                  state: r.undo.state,
                },
              } as const)
            : ({ ok: false, code: r.code } as const);
        });
        return done.held ? done.value : null;
      }),
    /**
     * Re-applies one undone `git_push` / `git_merge` as the owner (`MissionActionLedger.redo`) under the
     * write lock; `null` when busy. The one path the web (`missions.redo`) and the CLI (`redo`) share.
     * Enforcer of "only an owner redoes": here and in `MissionActionLedger.redo`; no agent tool calls
     * it (`mission-redo-landable.test.ts`, "an agent actor is refused").
     */
    redoAction: (
      actionId: string,
      actor: MissionActor,
    ): Promise<{ ok: true; action: UndoneAction } | { ok: false; code: string } | null> =>
      d.guarded(async () => {
        await live();
        if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' } as const;
        const done = await d.locked(async () => {
          const r = await d.build().act.ledger.redo(actionId, actor);
          return r.ok
            ? ({
                ok: true,
                action: {
                  id: r.redo.id,
                  class: r.redo.actionClass,
                  parentActionId: r.redo.parentActionId,
                  state: r.redo.state,
                },
              } as const)
            : ({ ok: false, code: r.code } as const);
        });
        return done.held ? done.value : null;
      }),
    /**
     * The owner lifts a breaker pause on one action class (`unpauseClass`) under the write lock; `null`
     * when busy. The one path the web (`missions.resumeClass`) and the CLI (`resume-class`) share, so
     * a pause never depends on an FYI card still being on screen. Enforcer of "only an owner": here
     * and in `unpauseClass`. Pinned by `__tests__/compose-missions-resume-class.test.ts`.
     */
    resumeClass: (
      missionId: string,
      cls: string,
      actor: MissionActor,
    ): Promise<{ ok: true } | { ok: false; code: string } | null> =>
      d.guarded(async () => {
        await live();
        if (!isOwnerActor({ id: actor })) return { ok: false, code: 'owner_required' } as const;
        const done = await d.locked(async () => {
          const b = d.build();
          if (b.view.getMission(missionId) === null) {
            return { ok: false, code: 'mission_not_found' } as const;
          }
          return unpauseClass({ store: b.view, audit: b.audit }, missionId, cls, actor);
        });
        return done.held ? done.value : null;
      }),
  };
}

export type { DecideResult, QuestionDelivery };
