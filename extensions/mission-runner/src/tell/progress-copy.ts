// The owner-facing words of `no_progress`. Split out of `blocked.ts` (size gate). Pinned by
// `version-achieve-replaced.test.ts` and the "blocked copy" cases of `mission-blocked.test.ts`.

/** Why the achieve step left a finished version open, in plain words, by `achieveIfDone`'s refusal code. */
const ACHIEVE_REFUSALS: Readonly<Record<string, string>> = {
  suite_failed:
    'the final check of the whole version found an item whose work is not done, not merged into the main branch, or not in the commit the version check ran on',
  not_achievable: 'the version is no longer open to be finished',
  spec_mismatch: "the version's locked description no longer matches what was signed",
  not_found: 'the version is missing',
};

/**
 * `detail` of `no_progress` (`BlockedTracker`): the tick's achieve refusal, when the version's items were all done
 * and only the achieve step was left. `item_not_done` is not one: items ended undone (`all_items_parked` says so).
 */
export function noProgressDetail(refused: string | undefined): string | undefined {
  return refused === undefined || refused === 'item_not_done' ? undefined : refused;
}

/**
 * `no_progress`: nothing new happened for several checks. When the only step left was marking the version
 * achieved and that step refused (`noProgressDetail`), the words say so and why, never only "nothing has changed".
 */
export function noProgressCopy(id: string, detail?: string): { sentence: string; fix: string } {
  if (detail === undefined) {
    return {
      sentence: 'Nothing has changed for several runs.',
      fix: `Run \`ethos missions show ${id}\` to see what it is waiting on, or \`ethos missions preflight ${id}\`.`,
    };
  }
  const why = ACHIEVE_REFUSALS[detail] ?? 'the final check of the whole version did not pass';
  return {
    sentence: `Every item of the current version is done, but the version cannot be marked achieved: ${why}.`,
    fix: `Run \`ethos missions show ${id}\` to see each item of the version and whether its work is merged, or \`ethos missions preflight ${id}\`.`,
  };
}
