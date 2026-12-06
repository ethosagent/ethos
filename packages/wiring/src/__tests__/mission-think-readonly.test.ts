// Think stays read-only when an initiative is linked to a mission (plan missions D3, Task 1.5).
// Same harness as `initiative-no-writes-full.e2e.test.ts`: the real runner and ledger, a scripted
// LLM, a hash of the temp home before and after. Linking writes the ledger only
// (`initiatives.mission_id`); the runner neither reads nor writes it. Lives in wiring, not
// mission-runner, because it needs initiative-store and the e2e helpers, which mission-runner may not import.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultPersonalityRegistry } from '@ethosagent/core';
import { InitiativeConfigService, loadInitiativeSettings } from '@ethosagent/initiative-runner';
import { MarkdownFileMemoryProvider } from '@ethosagent/memory-markdown';
import { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import { FsStorage } from '@ethosagent/storage-fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestSafety } from '../../../core/src/__tests__/helpers/test-safety';
import {
  createInitiativeRunnerFor,
  createLazyInitiativeStore,
  defaultInitiativeToolFactories,
} from '../initiatives';
import { diffHashes, hashTree, isLedgerFile, isShm, scriptedLLM } from './initiative-e2e-helpers';

const PERSONALITY = 'product-manager';
const PARENT = 'self-serve-activation';
const TOOLSET = ['read_file', 'search_files', 'web_search', 'web_extract', 'memory_read'];

let home: string;
let dataDir: string;
let repo: string;
const closers: Array<{ close(): void }> = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ethos-mission-think-'));
  dataDir = join(home, '.ethos');
  repo = join(home, 'repo');
  mkdirSync(join(dataDir, 'personalities', PERSONALITY), { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# app\n');
  writeFileSync(
    join(dataDir, 'constitution.yaml'),
    `initiatives:\n  readableRoots:\n    - ${repo}\n`,
  );
});

afterEach(() => {
  while (closers.length) closers.pop()?.close();
  rmSync(home, { recursive: true, force: true });
});

describe('a mission-linked initiative stays read-only', () => {
  it("a linked initiative's run writes only its ledger", async () => {
    const dir = join(dataDir, 'personalities', PERSONALITY, 'initiatives');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.yaml'), 'selfStart: false\n');
    const storage = new FsStorage();
    const ledger = createLazyInitiativeStore({ storage, dataDir });
    closers.push(ledger);
    const session = new SQLiteSessionStore(join(dataDir, 'sessions.db'));
    closers.push(session as unknown as { close(): void });
    const memory = new MarkdownFileMemoryProvider({ dir: dataDir, storage });
    const personalities = new DefaultPersonalityRegistry();
    personalities.define({ id: PERSONALITY, name: PERSONALITY, toolset: TOOLSET });
    const factories = defaultInitiativeToolFactories({
      env: {},
      toolsConfig: () => undefined,
      memory,
      session,
    });
    const { llm } = scriptedLLM([
      [
        { name: 'read_file', input: { path: join(repo, 'README.md') } },
        {
          name: 'initiative_propose',
          input: { question: 'Where do trial users stall?', estimate_usd: 0.5, days: 3 },
        },
      ],
      [],
    ]);
    const runner = createInitiativeRunnerFor({
      storage,
      dataDir,
      ledger,
      personalities,
      llm,
      safety: createTestSafety(),
      config: {},
      toolsConfig: () => undefined,
      memory,
      session,
      factories,
      clock: () => new Date('2026-11-28T10:00:00Z'),
    });
    const config = new InitiativeConfigService({
      storage,
      dataDir,
      store: ledger.store,
      constitution: async () => ({ initiatives: { readableRoots: [repo] } }),
      settings: async () => (await loadInitiativeSettings(storage, dataDir, PERSONALITY)).settings,
      toolset: () => TOOLSET,
      schedule: () => {},
    });
    const saved = await config.save({
      personalityId: PERSONALITY,
      op: 'create',
      sessionId: 'chat-1',
      confirmedBy: 'owner_chat',
      draft: {
        id: PARENT,
        version: 1,
        origin: 'human',
        created_in: 'chat',
        state: 'active',
        title: 'Self-serve activation',
        outcome: 'More trial users reach their first project',
        sources: [{ repo }, 'web'],
        exclude: [],
        guidance: [],
        autonomy: { mode: 'free_under', ask_above_usd: 1 },
        budget: { usd_per_day: 3, usd_per_exploration: 1, max_open_explorations: 3 },
        timeline: {
          explore_windows: ['every 6h'],
          window_minutes: 20,
          default_days: 7,
          review_on: '2026-12-20',
        },
        delivery: { owner_channel: 'telegram:1', digest_time: '09:00' },
      },
    });
    expect(saved).toMatchObject({ ok: true });
    const yamlsBefore = readdirSync(dir).sort();

    // Linking is a ledger write, made outside the runner.
    expect(ledger.store.setMissionLink(PARENT, 'habit-coach')).toBe(true);

    const before = hashTree(home, [home]);
    const survey = await runner.runSurvey(PARENT);
    const after = hashTree(home, [home]);

    expect(survey).toMatchObject({ kind: 'survey', endReason: 'done' });
    expect(survey.started).toHaveLength(1);
    const changed = diffHashes(before, after).filter((p) => !isLedgerFile(p) && !isShm(p));
    expect(changed).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(yamlsBefore);
    // The link survived the run, and the runner's rows carry no mission field.
    expect(ledger.store.listBriefsForMission('habit-coach')).toEqual([]);
    expect(Object.keys(ledger.store.getInitiative(PARENT) ?? {})).not.toContain('missionId');
  }, 60_000);

  it('the initiative runner source never mentions the mission link', () => {
    const src = join(__dirname, '..', '..', '..', '..', 'extensions', 'initiative-runner', 'src');
    const offenders = readdirSync(src)
      .filter((f) => f.endsWith('.ts'))
      .filter((f) =>
        /mission_id|setMissionLink|listBriefsForMission/.test(readFileSync(join(src, f), 'utf8')),
      );
    expect(offenders).toEqual([]);
  });
});
