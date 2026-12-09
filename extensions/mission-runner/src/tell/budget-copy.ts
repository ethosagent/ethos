// The words of `goal_budget_refused` (`blockedCopy`, blocked.ts). Split from blocked.ts for its size limit.

const money = (n: number): string => `$${Number(n.toFixed(2))}`;

const MACHINE_LIMIT = '`ethos missions settings set maxUsdPerDay <n>`';

/**
 * Words for `goal_budget_refused`. `detail` is `<refusal code>\n<goal hold>\n<cap>\n<used>\n<usd_per_day>`
 * (`BlockedTracker.observe`); an absent or odd one reads as the day cap with no numbers.
 */
export function budgetRefusedCopy(detail?: string): { sentence: string; fix: string } {
  const [code = 'day_cap', ...nums] = (detail ?? '').split('\n');
  const [usd, cap, used, perDay] = nums.map((n) => Number(n));
  const known = [usd, cap, used].every((n) => n !== undefined && Number.isFinite(n));
  const hold = known ? money(usd as number) : 'its spending limit';
  const left = known ? money(Math.max(0, (cap as number) - (used as number))) : 'too little';
  const capped = known ? money(cap as number) : 'the limit';
  const lower = 'or lower `grant.spend.usd_per_goal`';
  switch (code) {
    case 'total_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of the mission's ${capped} total is left.`,
        fix: `Raise \`grant.spend.usd_total\`, ${lower}, in the mission file (owner only).`,
      };
    case 'one_off_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, which is over the ${capped} limit for one spend.`,
        fix: `Raise \`grant.spend.one_off_max_usd\`, ${lower}, in the mission file (owner only).`,
      };
    case 'global_day_cap':
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of the ${capped} all missions may spend today on this machine is left.`,
        fix: `Raise the machine limit with ${MACHINE_LIMIT} (owner only), or lower \`grant.spend.usd_per_goal\` in the mission file.`,
      };
    case 'no_global_ceiling':
      return {
        sentence: 'No goal can start: this machine has no daily spending limit for missions set.',
        fix: `Set one with ${MACHINE_LIMIT} (owner only).`,
      };
    default: {
      // The machine limit (or this mission's share of it) is the binding one when it sits under the file's.
      const machine =
        known && perDay !== undefined && Number.isFinite(perDay) && (cap as number) < perDay;
      return {
        sentence: `No goal can start: each goal sets aside ${hold}, and only ${left} of today's ${capped} is left.`,
        fix: `Raise \`grant.spend.usd_per_day\`, ${lower}, in the mission file (owner only).${
          machine
            ? ` The machine limit also caps it: raise it with ${MACHINE_LIMIT} (owner only).`
            : ''
        }`,
      };
    }
  }
}
