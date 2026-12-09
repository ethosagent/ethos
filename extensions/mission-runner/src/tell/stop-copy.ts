import { CI_FIX_ROUNDS } from '../act/ci-repair';

// The owner-facing words of two stops at the mission's limits: a version that cannot finish (`all_items_parked`)
// and a red CI the mission can no longer repair (`ci_repair_exhausted`). Split out of `blocked.ts` (size gate).
// Pinned by `mission-blocked.test.ts` and the "no internal words" case of `mission-status-copy.test.ts`.

const LIST_MAX = 3;
const REASON_MAX = 160;

const clip = (s: string, max: number): string => {
  const line = s.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/**
 * Why the mission turned an item down, in plain words: the adoption refusals (`AdoptRefusal`) are named by what
 * they mean, never by their code; any other reason (a person's) is quoted as written.
 */
export function plainRefusal(reason: string): string {
  if (reason.startsWith('out_of_grant: ')) {
    const target = reason.slice('out_of_grant: '.length).replace(/: [a-z_]+$/, '');
    return `it would reach ${target}, which the mission is not allowed to touch`;
  }
  if (reason.startsWith('budget_')) return 'it does not fit the spending limits';
  if (reason.startsWith('scope_locked')) return 'the version was closed to new work';
  return `"${clip(reason, REASON_MAX)}"`;
}

/**
 * `detail` of `all_items_parked` (`BlockedTracker`): the first line is `yolo` or `standard`, then one line per dead
 * item, `<state>\t<title>\t<reason>` (`MissionVersions.achieveIfDone`'s `dead`).
 */
export function versionStopDetail(
  yolo: boolean,
  dead: ReadonlyArray<{ title: string; state: string; reason?: string }>,
): string {
  const flat = (s: string) => s.replace(/[\t\n\r]+/g, ' ');
  return [
    yolo ? 'yolo' : 'standard',
    ...dead.map((d) => `${d.state}\t${flat(d.title)}\t${flat(d.reason ?? '')}`),
  ].join('\n');
}

/**
 * `all_items_parked`: nothing in the version can move any more and some items ended without being done. Under YOLO
 * it is a stop at the mission's limits, said as one, never a request to edit the mission file: the mission
 * already retried, diagnosed and skipped what it could (`retryFailedItems`), and it never widens what it may touch
 * or spend. In standard mode the owner's ways forward are named.
 */
export function versionStopCopy(id: string, detail?: string): { sentence: string; fix: string } {
  const [mode = 'standard', ...lines] = (detail ?? '').split('\n');
  const items = lines
    .filter((l) => l !== '')
    .map((l) => {
      const [state = '', title = 'An item', reason = ''] = l.split('\t');
      const name = `"${clip(title, 80)}"`;
      if (state === 'failed') return `${name} failed`;
      if (state === 'parked') return `${name} was set aside`;
      return reason === ''
        ? `${name} was turned down`
        : `${name} was turned down because ${plainRefusal(reason)}`;
    });
  const more = items.length > LIST_MAX ? `, and ${items.length - LIST_MAX} more` : '';
  const what =
    items.length === 0
      ? 'some of its items failed or were set aside'
      : `${items.slice(0, LIST_MAX).join('; ')}${more}`;
  const sentence = `This version cannot finish: nothing else in it is still running, and ${what}.`;
  if (mode === 'yolo') {
    return {
      sentence,
      fix: `This is a stop at the mission's limits, and it asks nothing of you: it already retried, diagnosed and skipped what it could, it never widens what it may touch or spend to take back an item it turned down, and it never counts a version done with an item missing. See each item with \`ethos missions show ${id}\`.`,
    };
  }
  return {
    sentence,
    fix: `Run \`ethos missions show ${id}\` to see each item, then retry a failed one with \`ethos missions idea ${id} <item id> retry\`, or change the version's \`done_when\` in the mission file.`,
  };
}

/** `ci_repair_exhausted`; `detail` is `<goal id>\n<command>\n<reason>[\nrefused]` (`BlockedTracker`, `repairCiRed`). */
export function ciRepairExhaustedCopy(
  id: string,
  detail?: string,
): { sentence: string; fix: string } {
  const [goal = '<goal id>', command = 'the repository checks', reason = 'see its output', how] = (
    detail ?? ''
  ).split('\n');
  const fix = `Read the output with \`git notes --ref=ci-log show mission/${goal}\` in the repository, fix it on the branch \`mission/${goal}\`, then run \`ethos missions show ${id}\` to watch the merge.`;
  if (how === 'refused') {
    return {
      sentence: `The repository checks fail on the work of goal ${goal}, and the mission's fix for it was turned down because ${plainRefusal(reason)}, so nothing more is merged and the items after it wait. Failing: ${command}.`,
      fix,
    };
  }
  return {
    sentence: `The repository checks still fail on the work of goal ${goal} after ${CI_FIX_ROUNDS} rounds of fixes by the mission, so nothing more is merged and the items after it wait. Failing: ${command}. Cause: ${reason}.`,
    fix,
  };
}
