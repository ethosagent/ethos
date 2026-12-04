import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOAL_VERIFIER_KEYS } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { SETTINGS_INDEX } from '../lib/settings-index';
import {
  buildGoalVerifierPatch,
  goalVerifierFormValues,
  imageRefError,
  keyValueLinesError,
  personalitiesSummary,
  prunePreviewLines,
  pruneState,
  togglePersonalityInVerifierList,
  VERIFIER_RESTART_NOTICE,
} from '../lib/verifier-form';

// Verifier-first goals Task F4: every `goals.verifier.*` key is a labelled control. All but
// `personalities` are page-Save rows in Settings -> Execution -> Goal verification; `personalities` is the
// personality editor's Execution tab (the same split as `evolution.personalities`).
// Source-text technique, like settings-index-coverage.test.ts: apps/web has no jsdom.

const DIGEST = `sha256:${'c'.repeat(64)}`;
const VIEW = {
  mode: 'optional',
  personalities: ['coder'],
  smallGoalUsd: 1,
  skipOrigins: ['cron'],
  autoApprove: 't0',
  image: `img@${DIGEST}`,
  images: { postgres: `pg@${DIGEST}` },
  memoryMb: 4096,
  diskMb: 0,
  maxVerifySec: 600,
  judge: { models: ['gpt-review'], sameFamily: 'allow' },
  families: { 'gpt-review': 'openai' },
  channelApprovers: { slack: ['U1', 'U2'] },
  evidenceRetentionDays: 30,
  limits: {
    listingBytes: 1,
    fileBytes: 2,
    utilityTimeoutSec: 3,
    preludeTimeoutSec: 4,
    cpTimeoutSec: 5,
  },
} as const;

const LOADER_KEYS = [...GOAL_VERIFIER_KEYS];

const panes = join(import.meta.dirname, '..', 'panes');
const read = (p: string): string => readFileSync(p, 'utf8');
const paneSource = readdirSync(panes)
  .filter((f) => f.endsWith('.tsx'))
  .map((f) => read(join(panes, f)))
  .join('\n');
const hooks = read(
  join(import.meta.dirname, '..', '..', '..', 'features', 'goals', 'api', 'verifier.ts'),
);
const executionTab = read(
  join(import.meta.dirname, '..', '..', '..', 'components', 'personality', 'ExecutionTab.tsx'),
);

describe('every goals.verifier key has a control', () => {
  it.each(LOADER_KEYS.filter((k) => k !== 'personalities'))(
    'goals.verifier.%s is a page-Save row with a named Form.Item',
    (key) => {
      const formName = `goalVerifier.${key}`;
      const row = SETTINGS_INDEX.find((e) => e.formName === formName);
      expect(row, `no SETTINGS_INDEX row for ${formName}`).toBeDefined();
      expect(row?.category).toBe('execution');
      expect(row?.section).toBe('goal-verifier');
      expect(row?.saves).toBe('page');
      expect(row?.stateBacked).toBeUndefined();
      expect(row?.key?.startsWith(`goals.verifier.${key}`)).toBe(true);
      const literal = `name={[${formName
        .split('.')
        .map((s) => `'${s}'`)
        .join(', ')}]}`;
      expect(paneSource).toContain(literal);
      // A verifier is composed once per loop (`createGoalVerification`); no per-call re-read exists.
      expect(SETTING_APPLIES[formName]).toBeDefined();
    },
  );

  it('personalities is a control on the personality Execution tab and has no Settings row', () => {
    expect(SETTINGS_INDEX.some((e) => e.key === 'goals.verifier.personalities')).toBe(false);
    expect(SETTINGS_INDEX.some((e) => e.formName === 'goalVerifier.personalities')).toBe(false);
    expect(executionTab).toContain('goals.verifier.personalities');
    expect(executionTab).toContain('rpc.config.update');
  });
});

describe('the form', () => {
  it('refuses an image without @sha256:<64 hex>, accepts a pinned one', () => {
    expect(imageRefError(`img@${DIGEST}`)).toBeNull();
    expect(imageRefError('img:latest')).toMatch(/sha256/);
    expect(imageRefError(`img@sha256:${'c'.repeat(63)}`)).not.toBeNull();
    expect(imageRefError('')).toBeNull();
  });

  it('checks the driver=image lines: a floating tag and a bad driver are named', () => {
    expect(keyValueLinesError('images', `postgres=pg@${DIGEST}\nmysql=my@${DIGEST}`)).toBeNull();
    expect(keyValueLinesError('images', 'postgres=pg:16')).toMatch(/postgres/);
    expect(keyValueLinesError('images', `Pg 1=pg@${DIGEST}`)).not.toBeNull();
    expect(keyValueLinesError('families', 'gpt-review=openai')).toBeNull();
    expect(keyValueLinesError('families', 'novalue')).not.toBeNull();
    expect(keyValueLinesError('channelApprovers', 'slack=U1,U2')).toBeNull();
  });

  it('an empty personalities list reads as every personality that holds terminal', () => {
    expect(personalitiesSummary([])).toMatch(/every personality that holds terminal/i);
    expect(personalitiesSummary(['coder', 'sage'])).toBe('coder, sage');
  });

  it('the page Save patch carries every key except personalities, and clears defaults', () => {
    const values = goalVerifierFormValues({ ...VIEW, personalities: ['coder'] } as never);
    const patch = buildGoalVerifierPatch(values);
    expect(Object.keys(patch)).not.toContain('personalities');
    expect(patch.mode).toBe('optional');
    expect(patch.image).toBe(`img@${DIGEST}`);
    expect(patch.images).toEqual({ postgres: `pg@${DIGEST}` });
    expect(patch.channelApprovers).toEqual({ slack: ['U1', 'U2'] });
    expect(patch.judge).toEqual({ models: ['gpt-review'], sameFamily: 'allow' });
    expect(patch.limits?.cpTimeoutSec).toBe(5);
    // equal to the default clears the key so config.yaml does not pin defaults
    const dflt = buildGoalVerifierPatch(
      goalVerifierFormValues({
        ...VIEW,
        mode: 'off',
        smallGoalUsd: 0.5,
        memoryMb: 2048,
        diskMb: 8192,
        maxVerifySec: 1800,
        autoApprove: 'never',
        evidenceRetentionDays: 180,
        image: '',
        skipOrigins: ['cron', 'watcher'],
        judge: { models: [], sameFamily: 'review' },
      } as never),
    );
    expect(dflt.mode).toBeNull();
    expect(dflt.memoryMb).toBeNull();
    expect(dflt.image).toBeNull();
    expect(dflt.skipOrigins).toBeNull();
    expect(dflt.judge).toEqual({ models: null, sameFamily: null });
  });

  it('removing a record entry sends null for it; a blank limit clears it', () => {
    const values = goalVerifierFormValues(VIEW as never);
    const patch = buildGoalVerifierPatch({
      ...values,
      images: '',
      families: 'gpt-review=openai\nother=meta',
      limits: { ...values.limits, fileBytes: null },
    });
    expect(patch.images).toEqual({ postgres: null });
    expect(patch.families).toEqual({ 'gpt-review': 'openai', other: 'meta' });
    expect(patch.limits?.fileBytes).toBeNull();
  });

  it('an empty skipOrigins list is sent as [] (skip nothing), not cleared', () => {
    const values = goalVerifierFormValues(VIEW as never);
    expect(buildGoalVerifierPatch({ ...values, skipOrigins: [] }).skipOrigins).toEqual([]);
  });
});

describe('the personality list switch', () => {
  const all = ['coder', 'sage', 'ops'];
  it('adds and removes an id; the empty list already means everyone', () => {
    expect(togglePersonalityInVerifierList(['coder'], 'sage', true, all)).toEqual([
      'coder',
      'sage',
    ]);
    expect(togglePersonalityInVerifierList(['coder', 'sage'], 'sage', false, all)).toEqual([
      'coder',
    ]);
    expect(togglePersonalityInVerifierList([], 'sage', true, all)).toEqual([]);
  });
  it('switching one off from "everyone" lists the others', () => {
    expect(togglePersonalityInVerifierList([], 'sage', false, all)).toEqual(['coder', 'ops']);
  });
  it('refuses a result that would read as everyone (null)', () => {
    expect(togglePersonalityInVerifierList(['coder'], 'coder', false, all)).toBeNull();
    expect(togglePersonalityInVerifierList([], 'sage', false, ['sage'])).toBeNull();
  });
});

describe('restart notice, status and prune', () => {
  it('the notice names mode and the restart; mode applies on restart', () => {
    expect(VERIFIER_RESTART_NOTICE).toMatch(/goals\.verifier\.mode/);
    expect(VERIFIER_RESTART_NOTICE).toMatch(/restart/i);
    expect(SETTING_APPLIES['goalVerifier.mode']).toBe('gateway-restart');
    expect(paneSource).toContain('VERIFIER_RESTART_NOTICE');
  });

  it('the pane shows docker, the disk-cap note and the judge panel from goals.verifierStatus, read-only', () => {
    expect(paneSource).toContain('useVerifierStatus');
    expect(paneSource).toContain('diskCapNote');
    expect(paneSource).toContain('judge.warnings');
    expect(hooks).toContain('rpc.goals.verifierStatus()');
  });

  it('prune needs a dry-run preview for the same age before it can be confirmed', () => {
    expect(pruneState({ days: 30, preview: null })).toEqual({
      canPreview: true,
      canConfirm: false,
    });
    expect(pruneState({ days: 30, preview: { days: 30 } })).toEqual({
      canPreview: true,
      canConfirm: true,
    });
    // a changed age invalidates the preview
    expect(pruneState({ days: 7, preview: { days: 30 } }).canConfirm).toBe(false);
    expect(pruneState({ days: 0, preview: null }).canPreview).toBe(false);
    expect(pruneState({ days: 36_501, preview: null }).canPreview).toBe(false);
  });

  it('the preview and the result say what the CLI says: terminal goals, rows, blobs, shared', () => {
    const counts = {
      goals: 4,
      olderThanDays: 30,
      purged: 3,
      keptShared: 1,
      blobsRemoved: 2,
      bytesFreed: 99,
    };
    const dry = prunePreviewLines({ ...counts, dryRun: true }).join('\n');
    expect(dry).toMatch(/nothing was changed/i);
    expect(dry).toContain('4 terminal goals');
    expect(dry).toContain('3 evidence rows');
    const done = prunePreviewLines({ ...counts, dryRun: false }).join('\n');
    expect(done).toMatch(/Pruned/);
    expect(done).toContain('99 bytes freed');
    expect(paneSource).toContain('usePruneEvidence');
    expect(hooks).toContain('rpc.goals.evidence.prune(');
  });
});
