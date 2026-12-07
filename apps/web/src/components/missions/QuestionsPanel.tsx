export interface PanelQuestion {
  id: string;
  text: string;
  options: string[];
  recommended?: number;
  /** The item that waits; the rest of the mission carries on. */
  parkedItem?: string;
  /** Too long for a chat card: this page shows all of it and is where it can be approved. */
  webOnly?: boolean;
  /** The first 12 characters of the hash of the call's arguments. */
  argsSha?: string;
  at: string;
}

/** What the mission decided for the owner; another option overrides it. */
export interface PanelFyi {
  id: string;
  text: string;
  decided: string;
  options: string[];
  decidedIndex: number | null;
  overridden: boolean;
  at: string;
}

/** A text with its line breaks kept: the whole request is what an approval approves. */
function Lines(props: { text: string }) {
  return (
    <>
      {props.text.split('\n').map((line, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: lines of one static text
        <span key={i} className="mission-row-title" data-question-line>
          {line}
        </span>
      ))}
    </>
  );
}

/**
 * What the mission is asking, with one button per option and a skip: the web counterpart of the
 * owner-channel card (`apps/ethos/src/lib/mission-wiring.ts`) and `ethos missions questions`. It shows
 * the whole text (a tool approval carries the call's real arguments), and recent FYIs with a button
 * for every option the mission did not choose. Presentational; `MissionDetail` owns the RPC. Renders
 * nothing when there is nothing to show. Pinned by `pages/__tests__/missions-questions.test.ts`.
 */
export function QuestionsPanel(props: {
  questions: PanelQuestion[];
  fyis?: PanelFyi[];
  pending: boolean;
  error: string | null;
  onAnswer: (questionId: string, option: number | 'skip') => void;
}) {
  const fyis = props.fyis ?? [];
  if (props.questions.length === 0 && fyis.length === 0) return null;
  return (
    <div className="mission-rows" data-mission-questions data-mission-verb="questions">
      {props.questions.map((q) => (
        <div key={q.id} className="mission-row" data-question-id={q.id}>
          <Lines text={q.text} />
          {q.webOnly ? (
            <span className="mission-muted">
              Too long for a chat card, so it can be approved only here, where you can read all of
              it.
            </span>
          ) : null}
          {q.parkedItem ? (
            <span className="mission-muted">
              Waiting on you: {q.parkedItem}. The rest keeps going.
            </span>
          ) : null}
          <span className="mission-actions">
            {q.options.map((label, i) => (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: the option index is the answer
                key={i}
                type="button"
                data-mission-verb="answer"
                data-question-option={i}
                disabled={props.pending}
                onClick={() => props.onAnswer(q.id, i)}
              >
                {label}
                {q.recommended === i ? ' (Suggested)' : ''}
              </button>
            ))}
            <button
              type="button"
              data-question-option="skip"
              disabled={props.pending}
              onClick={() => props.onAnswer(q.id, 'skip')}
            >
              Skip
            </button>
          </span>
        </div>
      ))}
      {fyis.map((f) => (
        <div key={f.id} className="mission-row" data-fyi-id={f.id}>
          <Lines text={f.text} />
          <span className="mission-muted">
            Decided for you: {f.decided}
            {f.overridden ? ' (you changed it)' : ''}
          </span>
          {f.overridden || f.options.length < 2 ? null : (
            <span className="mission-actions">
              {f.options.map((label, i) =>
                i === f.decidedIndex ? null : (
                  <button
                    // biome-ignore lint/suspicious/noArrayIndexKey: the option index is the answer
                    key={i}
                    type="button"
                    data-fyi-option={i}
                    disabled={props.pending}
                    onClick={() => props.onAnswer(f.id, i)}
                  >
                    Change to: {label}
                  </button>
                ),
              )}
            </span>
          )}
        </div>
      ))}
      {props.error ? (
        <div role="alert" className="mission-error">
          {props.error}
        </div>
      ) : null}
    </div>
  );
}
