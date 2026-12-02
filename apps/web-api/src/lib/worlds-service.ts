import type { buildShareFeature } from '../features/share/wire';
import type { CreateWebApiOptions } from '../index';
import type { MemoryService } from '../services/memory.service';
import { WorldsService } from '../services/worlds.service';

/**
 * The owner's world-model surface. Cookie-only (SCOPE_MAP has no `worlds`); the actor is the
 * same `web:<admin>` the share links record. Extracted from `createWebApi` unchanged, to keep
 * `index.ts` inside its size ceiling.
 */
export function buildWorldsService(
  opts: Pick<CreateWebApiOptions, 'worlds' | 'personalities'>,
  share: Pick<ReturnType<typeof buildShareFeature>, 'actor' | 'service'>,
  memoryService: Pick<MemoryService, 'list'>,
): WorldsService {
  return new WorldsService({
    runtime: opts.worlds,
    actor: share.actor,
    publishWorld: (input) => share.service.publishWorld(input),
    personalityIds: async () => (await opts.personalities.list()).map((p) => p.id),
    memoryNotes: async (personalityId) => {
      const files = await memoryService.list(personalityId).catch(() => ({ items: [] }));
      return files.items.map((f) => ({ scope: `${personalityId}:${f.store}`, text: f.content }));
    },
  });
}
