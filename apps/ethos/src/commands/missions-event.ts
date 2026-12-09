import { EthosError } from '@ethosagent/types';
import { gitEventRequest, type MissionsRuntime } from '@ethosagent/wiring';
import type { MissionsOutput } from './missions';

// `ethos missions event <id> <kind> <sha>` (plan missions Task 4.6, D23): the call a bare repo's
// post-receive hook makes when CI fails, as actor `cli`: `MissionsRuntime.enqueueWake` with
// `{ source: 'event', event_ref: 'git:<kind>:<sha>' }`. It starts no turn and spends nothing: the
// wake queue refuses a kind the charter does not list (`event_not_in_charter`), and `claim`
// reserves budget before anything runs. Split from missions.ts for its size limit.
//
// Agent shell guard: the owner's verbs refuse from an agent's shell (`agentShellGuard`, an
// inherited `ETHOS_AGENT_SHELL=1`), and so does this one: a shell that could report its own CI
// failures could wake itself at will. The hook runs as the same uid as whoever pushed, so a push
// made from an agent's shell inherits the marker and the hook is refused (FORBIDDEN
// `owner_terminal_required`; `missions-cli-event.test.ts`, "from an agent shell"). Accepted, not
// worked around: install the hook so the owner's side runs it (a push from the owner's terminal, or
// the host service that mirrors the sandbox repo), never under the agent's environment.
// Limitation: a tripwire like the other verbs (`env -u ETHOS_AGENT_SHELL` bypasses it); the grant
// gate, the charter's trigger list and the budget are what bound a spoofed event.

export type EventCommandDeps = { missions: Pick<MissionsRuntime, 'enqueueWake'> };

const invalid = (cause: string, action: string): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action });

// Keyed by string: the queue's refusal codes also include the self-wake ones, which an event
// request never gets; those take the fallback.
const REFUSALS: Readonly<Record<string, readonly ['NOT_FOUND' | 'INVALID_INPUT', string]>> = {
  mission_not_found: ['NOT_FOUND', 'the mission does not exist'],
  mission_not_active: ['INVALID_INPUT', 'the mission is not active'],
  event_not_in_charter: ['INVALID_INPUT', "the charter's triggers do not list this event"],
  too_many_pending: ['INVALID_INPUT', 'the mission already has too many events waiting'],
};
const REFUSAL_FALLBACK = ['INVALID_INPUT', 'the queue refused the wake'] as const;

export async function runEventVerb(
  positionals: readonly string[],
  deps: EventCommandDeps,
  guard: (what: string) => void,
): Promise<MissionsOutput> {
  const [missionId, kind, sha] = positionals;
  const usage = 'ethos missions event <id> ci_failed <40-hex-sha>';
  if (missionId === undefined || kind === undefined || sha === undefined) {
    throw invalid('event needs a mission id, an event kind and a commit sha', usage);
  }
  guard('reporting a mission event');
  const built = gitEventRequest(missionId, kind, sha);
  if (!built.ok) {
    throw invalid(
      built.code === 'bad_sha'
        ? 'the sha must be 40 lowercase hex characters'
        : `unknown event kind "${kind}"`,
      usage,
    );
  }
  const r = await deps.missions.enqueueWake(built.req, 'cli');
  if (r === null) {
    throw new EthosError({
      code: 'DB_BUSY',
      cause: 'another Ethos process is writing missions (a tick, a save or a state change)',
      action: 'Wait a few seconds and run the command again.',
    });
  }
  if (!r.ok) {
    const [code, cause] = REFUSALS[r.code] ?? REFUSAL_FALLBACK;
    throw new EthosError({
      code,
      cause: `${r.code}: ${cause}`,
      action: `Nothing was queued. See the charter with "ethos missions show ${missionId}".`,
      details: { reason: r.code },
    });
  }
  return {
    lines: [`${missionId}: ${kind} ${r.duplicate ? 'already queued' : 'queued'} (${r.wakeupId})`],
    data: { wake: { missionId, wakeupId: r.wakeupId, duplicate: r.duplicate } },
  };
}
