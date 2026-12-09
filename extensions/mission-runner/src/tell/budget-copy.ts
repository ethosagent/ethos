// The words of `goal_budget_refused` (`blockedCopy`, blocked.ts). Split from blocked.ts for its size limit.

const money = (n: number): string => `$${Number(n.toFixed(2))}`;

const MACHINE_LIMIT = '`ethos missions settings set maxUsdPerDay <n>`';

/**
 * Words for `goal_budget_refused`. `detail` is `<refusal code>\n<goal hold>\n<cap>\n<used>\n<usd_per_day>`
 * (`BlockedTracker.observe`); an absent or odd one reads as the day cap with no numbers. The hold is the one
 * refused: the bridge sizes a goal's hold to the budget left (`sizeGoalHold`), so a refusal means even the
 * smallest start (`goalHoldFloor`) did not fit. The day limits reset at 00:00 UTC, so those are waits; the
 * total and one-spend limits and a missing machine limit only the owner can change, so those are stops.
 */
export function budgetRefusedCopy(detail?: string): { sentence: string; fix: string } {
  const [code = 'day_cap', ...nums] = (detail ?? '').split('\n');
  const [usd, cap, used, perDay] = nums.map((n) => Number(n));
  const known = [usd, cap, used].every((n) => n !== undefined && Number.isFinite(n));
  const hold = known ? `at least ${money(usd as number)}` : 'more than is left';
  const left = known ? money(Math.max(0, (cap as number) - (used as number))) : 'too little';
  const capped = known ? money(cap as number) : 'the limit';
  const resets =
    'Nothing to do: goals start again on their own when the day limit resets (00:00 UTC).';
  switch (code) {
    case 'total_cap':
      return {
        sentence: `No goal can start: the next goal needs ${hold}, and only ${left} of the mission's ${capped} total is left.`,
        fix: 'This is a stop, not a wait: raise `grant.spend.usd_total` in the mission file (owner only).',
      };
    case 'one_off_cap':
      return {
        sentence: `No goal can start: the next goal needs ${hold}, which is over the ${capped} limit for one spend.`,
        fix: 'This is a stop, not a wait: raise `grant.spend.one_off_max_usd` in the mission file (owner only).',
      };
    case 'global_day_cap':
      return {
        sentence: `No goal can start today: the next goal needs ${hold}, and only ${left} of the ${capped} all missions may spend today on this machine is left.`,
        fix: `${resets} To start sooner, raise the machine limit with ${MACHINE_LIMIT} (owner only).`,
      };
    case 'no_global_ceiling':
      return {
        sentence: 'No goal can start: this machine has no daily spending limit for missions set.',
        fix: `This is a stop, not a wait: set one with ${MACHINE_LIMIT} (owner only).`,
      };
    default: {
      // The machine limit (or this mission's share of it) is the binding one when it sits under the file's.
      const machine =
        known && perDay !== undefined && Number.isFinite(perDay) && (cap as number) < perDay;
      return {
        sentence: `No goal can start today: the next goal needs ${hold}, and only ${left} of today's ${capped} is left.`,
        fix: `${resets} To start sooner, raise \`grant.spend.usd_per_day\` in the mission file (owner only).${
          machine
            ? ` The machine limit also caps it: raise it with ${MACHINE_LIMIT} (owner only).`
            : ''
        }`,
      };
    }
  }
}

/**
 * Words for `goal_budget_stopped` (and the feed event of the same code): a goal the runner stopped at its cost cap.
 * `detail` is `<title>\n<bound>\n<spent>\n<cap>\n<estimate>` (`budgetStopDetail`, act/budget-stop.ts). The day limits
 * reset at 00:00 UTC, so those are waits; the item then starts again with a fresh goal by itself, as it does once an
 * owner raises the limit that bound. The total, one-spend and per-goal limits only the owner can change.
 */
export function budgetStopCopy(detail?: string): { sentence: string; fix: string } {
  const [title = 'An item', bound = 'per_goal', ...nums] = (detail ?? '').split('\n');
  const [spent, cap] = nums.map((n) => Number(n));
  const had =
    spent !== undefined && cap !== undefined && Number.isFinite(spent) && Number.isFinite(cap)
      ? ` after ${money(spent)}, over the ${money(cap)} it could use`
      : '';
  const stop = `${title} stopped${had}, so its goal was cut short`;
  const again = 'the item starts again with a fresh goal on its own';
  const resets = `Nothing to do: ${again} when the day limit resets (00:00 UTC).`;
  switch (bound) {
    case 'global_day':
      return {
        sentence: `${stop}: that was all that was left of today's limit for all missions on this machine.`,
        fix: `${resets} To continue sooner, raise the machine limit with ${MACHINE_LIMIT} (owner only).`,
      };
    case 'day':
      return {
        sentence: `${stop}: that was all that was left of today's limit for this mission.`,
        fix: `${resets} To continue sooner, raise \`grant.spend.usd_per_day\` in the mission file (owner only).`,
      };
    case 'total':
      return {
        sentence: `${stop}: that was all that was left of the mission's total limit.`,
        fix: `This is a stop, not a wait: raise \`grant.spend.usd_total\` in the mission file (owner only); ${again} then.`,
      };
    case 'one_off':
      return {
        sentence: `${stop}: that is the limit for one spend.`,
        fix: `This is a stop, not a wait: raise \`grant.spend.one_off_max_usd\` in the mission file (owner only); ${again} then.`,
      };
    default:
      return {
        sentence: `${stop}: that is the limit for one goal.`,
        fix: `This is a stop, not a wait: raise \`grant.spend.usd_per_goal\` in the mission file (owner only); ${again} then.`,
      };
  }
}
