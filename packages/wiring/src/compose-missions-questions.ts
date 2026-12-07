import {
  type DecideInput,
  type DecideResult,
  type MissionActionLedger,
  type MissionAudit,
  MissionDecisionService,
  type MissionNotify,
  type MissionStateMachine,
  MissionVersions,
  type OpenQuestion,
  parseMissionOwnerChannel,
  type QuestionDelivery,
} from '@ethosagent/mission-runner';
import type { Constitution, Mission, MissionActor, MissionStoreNoUpdate } from '@ethosagent/types';

// The questions half of Task 2.6a, composed (plan missions): the `MissionDecisionService` the web,
// the CLI and a card tap all call, and the `MissionVersions` the runner ticks. Kept out of
// compose-missions.ts (size limit); that file calls `buildQuestionParts` once per opened ledger.

/** Sends a question or FYI card to one external owner chat. The host binds it (`sendQuestionCard`). */
export type SendQuestionCard = (
  target: { platform: string; chatId: string },
  delivery: QuestionDelivery,
  fallbackText: string,
) => Promise<boolean | 'held' | 'owed'>;

export interface QuestionPartsDeps {
  view: MissionStoreNoUpdate;
  audit: MissionAudit;
  machine: MissionStateMachine;
  constitution: () => Promise<Constitution>;
  ledger: Pick<MissionActionLedger, 'undo'>;
  /** The owner channel of a mission's saved charter; `null` when it cannot be read. */
  ownerChannelOf: (missionId: string) => Promise<string | null>;
  notify: () => MissionNotify | undefined;
  sendCard: () => SendQuestionCard | undefined;
}

/** What a text-only channel is sent. No tap works on it, so it names where to answer. */
export function questionText(d: QuestionDelivery): string {
  if (d.kind === 'question') {
    const opts = d.options.map((o) => o.label).join(' / ');
    return [
      `A question about ${d.title}`,
      d.text,
      ...(d.parkedItem ? [`Waiting on this: ${d.parkedItem}. The rest keeps going.`] : []),
      `Options: ${opts}`,
      `Answer it in Ethos: ethos missions show ${d.missionId}`,
    ].join('\n');
  }
  return [
    `Decided for you on ${d.title}`,
    d.text,
    `Chose: ${d.decided}`,
    'You can undo this in Ethos.',
  ].join('\n');
}

/**
 * Delivery to the owner channel: `local` needs nothing (the web mission page, the local inbox and
 * `ethos missions show` list open questions), an external chat gets the card through `sendCard`, or
 * the text through the report notifier. A send that fails or has no sender is not retried here: the
 * question is stored, and `MissionDecisionService.deliver` is best effort by contract.
 */
export function createQuestionDelivery(d: QuestionPartsDeps) {
  return async (mission: Mission, delivery: QuestionDelivery): Promise<void> => {
    const raw = await d.ownerChannelOf(mission.id);
    const channel = parseMissionOwnerChannel(raw ?? 'local');
    if (channel === null || channel.kind === 'local') return;
    const target = { platform: channel.platform, chatId: channel.chatId };
    const text = questionText(delivery);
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
    act: { ledger: Pick<MissionActionLedger, 'undo'> };
  };
  refusals: {
    disabled: { code: string; message: string };
    disposed: { code: string; message: string };
  };
}

/**
 * The surface-facing question methods of `MissionsRuntime` (`openQuestions`, `answerQuestion`,
 * `recordRefusedTap`, `undoAction`). Reads never open a ledger that does not exist; writes run under
 * the mission write lock like `decideIdea`. Pinned by `compose-missions-questions.test.ts`.
 */
export function questionMethods(d: QuestionMethodsDeps) {
  const live = async (): Promise<void> => {
    if (d.disposed())
      throw new Error(`${d.refusals.disposed.code}: ${d.refusals.disposed.message}`);
    if (await d.inert()) {
      throw new Error(`${d.refusals.disabled.code}: ${d.refusals.disabled.message}`);
    }
  };
  return {
    openQuestions: (missionId: string): Promise<OpenQuestion[]> =>
      d.guarded(async () => {
        if (d.disposed())
          throw new Error(`${d.refusals.disposed.code}: ${d.refusals.disposed.message}`);
        if (await d.inert()) return [];
        return d.build().questions.open(missionId);
      }),
    answerQuestion: (input: DecideInput): Promise<DecideResult | null> =>
      d.guarded(async () => {
        await live();
        const done = await d.locked(async () => d.build().questions.decide(input));
        return done.held ? done.value : null;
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
    ): Promise<{ ok: true } | { ok: false; code: string } | null> =>
      d.guarded(async () => {
        await live();
        const done = await d.locked(async () => {
          const r = await d.build().act.ledger.undo(actionId, actor);
          return r.ok ? ({ ok: true } as const) : ({ ok: false, code: r.code } as const);
        });
        return done.held ? done.value : null;
      }),
  };
}

export type { DecideResult, QuestionDelivery };
