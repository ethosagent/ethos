// The words of the start waits and the goal-check stalls (`blockedCopy`, blocked.ts): `seed_waiting`, `seed_parked`,
// `waiting_earlier_item`, `goal_awaiting_approval`, `goal_no_checks`, `goal_checks_unlockable`. Split from blocked.ts
// for its size limit. Under YOLO (`yolo` true) the mission settles these itself, so the copy never asks the owner to
// act on what the mission handles: it says what the mission is doing, and names a fix only for a real stop.
// Pinned by `mission-blocked.test.ts`, `seed-requeue.test.ts` and `landing-wait.test.ts`.

import type { FailedItem } from './blocked';

export interface Copy {
  sentence: string;
  fix: string;
}

/** `seed_waiting`. `detail` is `<title>\n<folder>\n<remote>\n<paths>` (`startWaitOf`); no paths: the box was unreachable. */
export function seedWaitingCopy(id: string, detail: string | undefined, yolo: boolean): Copy {
  const [title = 'An item', folder = '', remote = '', paths = ''] = (detail ?? '').split('\n');
  if (paths === '') {
    return {
      sentence: `${title} is waiting: its goal box could not be reached.`,
      fix: `It starts again on its own within 10 minutes; if it keeps happening run \`ethos missions preflight ${id}\`.`,
    };
  }
  const main = remote === '' ? 'the remote' : `${remote} main`;
  const sentence = `${title} is waiting: the workspace folder ${folder} has changes that are not on ${main} or in an earlier goal's work (${paths}).`;
  if (yolo) {
    return {
      sentence,
      fix: "Nothing to do: the mission moves a failed goal's leftover files out of its own folder and starts the item again on its own within 10 minutes. Files it did not write stay, and if they keep blocking the item it stops and says so.",
    };
  }
  return {
    sentence,
    fix: `Move those files out of the folder, or commit them to ${main} yourself; the item starts again on its own within 10 minutes.`,
  };
}

/** `seed_parked`: a failed item whose goal kept hitting a seed block (`SEED_REQUEUE_CAP`); `item.error` is the goal's text. */
export function seedParkedCopy(id: string, item: FailedItem | undefined, yolo: boolean): Copy {
  const ref = item?.id ?? '<item id>';
  const title = item?.title ?? 'An item';
  const paths = /seed_folder_diverged: (.*)$/.exec(item?.error ?? '')?.[1] ?? '';
  const retry = `run \`ethos missions idea ${id} ${ref} retry\``;
  if (paths === '') {
    return {
      sentence: `${title} stopped starting: its goal box could not be reached after several tries.`,
      fix: `Run \`ethos missions preflight ${id}\`, follow its Fix lines, then ${retry}.`,
    };
  }
  if (yolo) {
    // Under YOLO the mission's own leftovers are moved out and the item retried; what stays is not the mission's.
    return {
      sentence: `${title} stopped: its workspace folder holds changes the mission did not make (${paths}), and the mission never moves or deletes files it did not write.`,
      fix: `This is a stop, not a wait: move those files out of the folder or commit them to the remote, then ${retry}.`,
    };
  }
  return {
    sentence: `${title} stopped starting: its workspace folder still holds changes the goal cannot start from (${paths}).`,
    fix: `Clear the listed files from the workspace folder (move them out, or commit them to the remote yourself), then ${retry}.`,
  };
}

/**
 * `waiting_earlier_item`. `detail` is `<title>\n<earlier title>\n<why>\n<earlier id>` (`BlockedTracker`,
 * `startWaitOf`); `missionId` names the mission in the retry command of a stopped earlier item.
 */
export function waitingEarlierCopy(
  detail: string | undefined,
  yolo: boolean,
  missionId = '<mission id>',
): Copy {
  const [title = 'An item', earlier = 'an earlier item', why = 'review', earlierId = ''] = (
    detail ?? ''
  ).split('\n');
  const retry = `\`ethos missions idea ${missionId} ${earlierId || '<item id>'} retry\``;
  // A stopped dependency holds its dependents until the owner retries it (`stoppedEarlierOf`).
  if (why === 'stopped') {
    return {
      sentence: `${title} waits for ${earlier}, which it builds on: ${earlier} stopped without finishing, so the version cannot go on.`,
      fix: `Read ${earlier}'s goals on the Goals page, then run ${retry} to try it again with a fresh goal.`,
    };
  }
  if (why === 'failed') {
    return {
      sentence: `${title} waits for ${earlier}, which it builds on and which failed.`,
      fix: yolo
        ? `Nothing to do while the mission diagnoses and retries it; if it stops, run ${retry}.`
        : `Answer the mission's question about ${earlier} (\`ethos missions questions\`), or run ${retry}.`,
    };
  }
  // Each wait has the fix that works for ITS state (`startWaitOf`, pinned by seed-requeue.test.ts).
  if (why === 'landing') {
    return {
      sentence: `${title} waits for ${earlier}, whose finished work is not merged into the main branch yet, so it would start from a main without it.`,
      fix: 'Nothing to do: the mission merges it once CI passes, then starts this item on its own.',
    };
  }
  if (why === 'ci_fixing') {
    return {
      sentence: `${title} waits for ${earlier}: CI failed on its work and the mission is fixing it.`,
      fix: 'Nothing to do: once the fix passes CI, the mission merges both and starts this item on its own.',
    };
  }
  if (why === 'recording') {
    return {
      sentence: `${title} waits for ${earlier}, whose finished work is still being saved.`,
      fix: `This clears on its own; if it does not, retry ${earlier}'s goal on the Goals page.`,
    };
  }
  if (why === 'approval') {
    return yolo
      ? {
          sentence: `${title} waits for ${earlier}, whose checks the mission is locking.`,
          fix: 'Nothing to do: the mission approves the checks of its own goals and starts this item on its own.',
        }
      : {
          sentence: `${title} waits for ${earlier}, whose checks have not been approved yet.`,
          fix: `Approve ${earlier}'s checks on the Goals page.`,
        };
  }
  return yolo
    ? {
        sentence: `${title} waits for ${earlier}, whose result the mission is reviewing.`,
        fix: 'Nothing to do: the mission accepts, retries or skips it on its own.',
      }
    : {
        sentence: `${title} waits for ${earlier}, whose work has not been accepted yet.`,
        fix: `Accept or retry ${earlier}'s goal on the Goals page.`,
      };
}

/** `goal_awaiting_approval`, `goal_no_checks`, `goal_checks_unlockable`. */
export function goalChecksCopy(
  code: 'goal_awaiting_approval' | 'goal_no_checks' | 'goal_checks_unlockable',
  yolo: boolean,
): Copy {
  if (yolo) {
    // Under YOLO the approver locks the checks, or rejects a draft it cannot lock (`checks_redraft`) so a fresh goal
    // drafts them again; this shows only while that was refused this run, and it is tried again on the next.
    const what = {
      goal_awaiting_approval: 'A goal is waiting for its checks to be locked',
      goal_no_checks: 'A goal finished planning with no checks drafted',
      goal_checks_unlockable: 'A goal drafted checks that lock a file missing from the workspace',
    }[code];
    return {
      sentence: `${what}; the mission's own approval or redraft was refused this run, so it tries again on the next.`,
      fix: 'Nothing to do; if it repeats, read the goal with `ethos goals checks <goal id>` and the server log.',
    };
  }
  switch (code) {
    case 'goal_awaiting_approval':
      return {
        sentence: 'A goal is waiting for its checks to be approved by a person.',
        fix: 'Read the checks with `ethos goals checks <goal id>` (it prints the exact approve command), then approve them with `ethos goals approve <goal id> --rev <n> --sha <prefix>`.',
      };
    case 'goal_no_checks':
      return {
        sentence:
          'A goal finished planning with no checks drafted, so there is nothing to approve.',
        fix: 'Draft the checks yourself with `ethos goals checks draft <goal id>`, read them with `ethos goals checks <goal id>`, then approve them with `ethos goals approve <goal id> --rev <n> --sha <prefix>`.',
      };
    case 'goal_checks_unlockable':
      return {
        sentence:
          'A goal drafted checks that cannot be locked, because a file they lock does not exist in the workspace.',
        fix: 'Reject the checks with `ethos goals reject <goal id> --reason "do not lock files the goal will create"`, so the goal drafts them again without that file. Approving them cannot work.',
      };
  }
}
