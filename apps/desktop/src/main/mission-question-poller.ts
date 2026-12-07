import {
  type MissionSummary,
  MissionsListOutputSchema,
  MissionsQuestionsOutputSchema,
} from '@ethosagent/web-contracts';

// Missions task 5.5, surface table row "Desktop": the main process learns of a newly opened mission
// question by polling the same `/rpc/missions/{list,questions}` the web page calls (no new transport;
// the session's `ethos_auth` cookie authenticates, local and remote alike). One question notifies
// once: `seen` holds the ids already announced and drops an id when the question is no longer open.
// LIMITATION: `seen` lives in memory, so a question still open after the app restarts notifies once
// more. Tests: `__tests__/mission-question-poller.test.ts`.

export const MISSION_QUESTION_POLL_MS = 30_000;

export interface MissionQuestionRpc {
  list(): Promise<{ enabled: boolean; missions: MissionSummary[] }>;
  questions(id: string): Promise<Array<{ id: string; parkedItem?: string | undefined }>>;
}

export interface MissionQuestionPollerDeps {
  rpc: MissionQuestionRpc;
  notify(mission: MissionSummary, parkedItem: string): void;
  onError?(err: unknown): void;
}

/** `rpc` over the Electron session's cookie-carrying fetch; the bodies are parsed, never cast. */
export function createMissionQuestionRpc(
  baseUrl: () => string,
  fetchFn: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
  }>,
): MissionQuestionRpc {
  async function call(path: string, input: Record<string, unknown>): Promise<unknown> {
    const base = baseUrl();
    const res = await fetchFn(`${base}/rpc/missions/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ json: input }),
    });
    if (!res.ok) throw new Error(`missions/${path}: HTTP ${res.status}`);
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && 'json' in body ? body.json : undefined;
  }
  return {
    async list() {
      return MissionsListOutputSchema.parse(await call('list', {}));
    },
    async questions(id) {
      return MissionsQuestionsOutputSchema.parse(await call('questions', { id })).questions;
    },
  };
}

export function createMissionQuestionPoller(deps: MissionQuestionPollerDeps): {
  tick(): Promise<void>;
} {
  const seen = new Set<string>();
  let running = false;
  return {
    async tick() {
      if (running) return;
      running = true;
      try {
        const { enabled, missions } = await deps.rpc.list();
        const open = new Set<string>();
        if (enabled) {
          for (const m of missions) {
            if (m.state === 'draft' || m.state === 'stopped' || m.state === 'ended') continue;
            for (const q of await deps.rpc.questions(m.id)) {
              open.add(q.id);
              if (seen.has(q.id)) continue;
              seen.add(q.id);
              deps.notify(m, q.parkedItem ?? m.title);
            }
          }
        }
        for (const id of seen) if (!open.has(id)) seen.delete(id);
      } catch (err) {
        deps.onError?.(err);
      } finally {
        running = false;
      }
    },
  };
}
