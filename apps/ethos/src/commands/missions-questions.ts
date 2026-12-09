import type { FyiSummary, OpenQuestion } from '@ethosagent/wiring';

// The text of `ethos missions questions <id>` and the open questions in `ethos missions show <id>`
// (plan missions, Task 2.6a review, S5). The web mission page shows the same rows
// (`apps/web/src/components/missions/QuestionsPanel.tsx`); both read `MissionsRuntime.openQuestions`
// and `recentFyis`. The full text is printed, never cut: it is what an approval approves.

/** The lines for one open question: its id, the full text, the numbered options. */
export function questionLines(q: OpenQuestion): string[] {
  const options = q.options.map(
    (o, i) => `  ${i}: ${o.label}${q.recommended === i ? ' (suggested)' : ''}`,
  );
  return [
    `Question ${q.id}${q.parkedItem ? ` (waiting: ${q.parkedItem})` : ''}`,
    ...q.text.split('\n').map((l) => `  ${l}`),
    ...(q.webOnly ? ['  Too long for a chat card: approve it here or on the web page.'] : []),
    ...options,
  ];
}

/** The lines for the FYIs the mission wrote for the owner: what it chose, and the other options. */
export function fyiLines(f: FyiSummary): string[] {
  const others = f.options.filter((_, i) => i !== f.decidedIndex);
  return [
    `FYI ${f.id}${f.overridden ? ' (you changed it)' : ''}: ${f.text.split('\n')[0] ?? ''}`,
    `  Chose: ${f.decided}`,
    ...(others.length > 0 && !f.overridden
      ? [`  Change it: ethos missions answer <mission> ${f.id} <option number | undo>`]
      : []),
  ];
}

/**
 * The option an `answer` argument names: `skip`, `undo`, an option number as printed by
 * `questions`, or an option label (case-insensitive). Null when it names none.
 */
export function parseAnswerOption(
  raw: string,
  options: readonly string[],
): number | 'skip' | 'undo' | null {
  const word = raw.trim().toLowerCase();
  if (word === 'skip' || word === 'undo') return word;
  if (/^\d+$/.test(word)) {
    const n = Number(word);
    return n < options.length ? n : null;
  }
  const i = options.findIndex((o) => o.toLowerCase() === word);
  return i >= 0 ? i : null;
}
