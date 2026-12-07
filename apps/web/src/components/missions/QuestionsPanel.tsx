export interface PanelQuestion {
  id: string;
  text: string;
  options: string[];
  recommended?: number;
  /** The item that waits; the rest of the mission carries on. */
  parkedItem?: string;
  at: string;
}

/**
 * What the mission is asking, with one button per option and a skip: the web counterpart of the
 * owner-channel card (`apps/ethos/src/lib/mission-wiring.ts`). Presentational; `MissionDetail` owns
 * the RPC. Renders nothing when no question is open. Pinned by `pages/__tests__/missions-questions.test.ts`.
 */
export function QuestionsPanel(props: {
  questions: PanelQuestion[];
  pending: boolean;
  error: string | null;
  onAnswer: (questionId: string, option: number | 'skip') => void;
}) {
  if (props.questions.length === 0) return null;
  return (
    <div className="mission-rows" data-mission-questions>
      {props.questions.map((q) => (
        <div key={q.id} className="mission-row" data-question-id={q.id}>
          <span className="mission-row-title">{q.text}</span>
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
      {props.error ? (
        <div role="alert" className="mission-error">
          {props.error}
        </div>
      ) : null}
    </div>
  );
}
