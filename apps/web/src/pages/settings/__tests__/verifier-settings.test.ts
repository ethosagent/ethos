import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GOAL_VERIFIER_KEYS } from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { SETTINGS_INDEX } from '../lib/settings-index';
import {
  afterPrune,
  buildGoalVerifierPatch,
  FROZEN_LIST_NOTICE,
  goalVerifierFormValues,
  imageRefError,
  keyValueLinesError,
  PRUNE_MAX_DAYS,
  PRUNE_MIN_DAYS,
  personalitiesSummary,
  pruneAgeError,
  pruneControls,
  prunePreviewLines,
  pruneState,
  switchOffNotice,
  togglePersonalityInVerifierList,
  usdError,
  VERIFIER_RESTART_NOTICE,
  verifierRiskWarnings,
  verifierSwitchView,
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

  it('an empty personalities list reads as every personality (ruling P31: no terminal filter exists)', () => {
    expect(personalitiesSummary([])).toBe('Every personality');
    expect(paneSource + executionTab).not.toMatch(/holds terminal/i);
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
  it('the switch view: checked for everyone or a listed id; the last listed one is locked', () => {
    const v = (list: string[], id = 'coder', mode = 'optional') =>
      verifierSwitchView({ list, id, allIds: all, mode: mode as 'optional' });
    expect(v([]).checked).toBe(true);
    expect(v(['coder']).checked).toBe(true);
    expect(v(['sage'], 'coder').checked).toBe(false);
    expect(v(['coder']).lastOne).toBe(true);
    expect(v(['coder', 'sage']).lastOne).toBe(false);
    expect(v(['sage'], 'coder').lastOne).toBe(false);
    expect(v([]).lastOne).toBe(false);
  });
  it('the switch note: restart, off, last one, and the frozen list for an explicit one', () => {
    const note = (list: string[], mode = 'optional') =>
      verifierSwitchView({ list, id: 'coder', allIds: all, mode: mode as 'optional' }).note;
    expect(note([])).toMatch(/Every personality/);
    expect(note([])).not.toContain(FROZEN_LIST_NOTICE);
    expect(note(['coder', 'sage'])).toContain(FROZEN_LIST_NOTICE);
    expect(note(['coder', 'sage'])).toMatch(/restart/i);
    expect(note(['coder'])).toMatch(/only listed personality/);
    expect(note([], 'off')).toMatch(/verifier is off/);
  });
  it('switching one off from everyone says new personalities are not verified unless added', () => {
    expect(switchOffNotice([], false)).toBe(FROZEN_LIST_NOTICE);
    expect(switchOffNotice([], true)).toBeNull();
    expect(switchOffNotice(['coder', 'sage'], false)).toBeNull();
    expect(FROZEN_LIST_NOTICE).toMatch(/created later are not verified unless you add them/);
    expect(executionTab).toContain('switchOffNotice(');
    expect(executionTab).not.toContain('(err as Error)');
  });
  it('refuses a result that would read as everyone (null)', () => {
    expect(togglePersonalityInVerifierList(['coder'], 'coder', false, all)).toBeNull();
    expect(togglePersonalityInVerifierList([], 'sage', false, ['sage'])).toBeNull();
  });
});

describe('form edges', () => {
  it('a name appearing twice is refused, naming it', () => {
    expect(keyValueLinesError('families', 'a=meta\na=openai')).toMatch(/a appears twice/);
  });
  it('family names are lowercased on save, so a typed "Meta" cannot fail the whole page Save', () => {
    const values = goalVerifierFormValues(VIEW as never);
    expect(buildGoalVerifierPatch({ ...values, families: 'a=Meta' }).families).toEqual({
      a: 'meta',
      'gpt-review': null,
    });
  });
  it('the view carries families and approvers into the form text', () => {
    const values = goalVerifierFormValues(VIEW as never);
    expect(values.families).toBe('gpt-review=openai');
    expect(values.channelApprovers).toBe('slack=U1,U2');
    expect(values.loaded.families).toEqual(['gpt-review']);
  });
  it('a stored approver line with no ids loads as `slack=` and is accepted, meaning "remove"', () => {
    const values = goalVerifierFormValues({ ...VIEW, channelApprovers: { slack: [] } } as never);
    expect(values.channelApprovers).toBe('slack=');
    expect(keyValueLinesError('channelApprovers', values.channelApprovers)).toBeNull();
    expect(keyValueLinesError('images', 'postgres=')).not.toBeNull();
    expect(buildGoalVerifierPatch(values).channelApprovers).toEqual({ slack: [] });
  });
  // F4: the budget field shows the refusal itself instead of a failed Save.
  it('usdError flags only what the writer would serialize in exponent form', () => {
    expect(usdError(0.12345)).toBeNull();
    expect(usdError(2_000_000)).toBeNull();
    expect(usdError(null)).toBeNull();
    expect(usdError(1e-7)).toMatch(/plain decimal/);
    expect(usdError(1e21)).toMatch(/plain decimal/);
    expect(usdError(-1)).toMatch(/zero or more/);
    expect(paneSource).toMatch(/'smallGoalUsd'\]\} rules=\{\[usdRule\]\}/);
  });

  it('the retention age is bounded where prune is (36500)', () => {
    expect(paneSource).toMatch(
      /evidenceRetentionDays'\]\} style=\{NONE\}>\s*<InputNumber min=\{1\} max=\{36_500\}/,
    );
  });
  it('retention is read live (the prune dialog), everything else on restart', () => {
    expect(SETTING_APPLIES['goalVerifier.evidenceRetentionDays']).toBe('live');
    expect(SETTING_APPLIES['goalVerifier.memoryMb']).toBe('gateway-restart');
  });
  it('the image row carries the digest rule and the restart notice is rendered as an Alert', () => {
    expect(paneSource).toContain("name={['goalVerifier', 'image']} rules={[imageRule]}");
    expect(paneSource).toMatch(/<Alert[^>]*message=\{VERIFIER_RESTART_NOTICE\}/);
  });
});

describe('warnings on trust-relevant settings', () => {
  const base = goalVerifierFormValues({
    ...VIEW,
    autoApprove: 'never',
    judge: { models: [], sameFamily: 'review' },
    families: {},
    channelApprovers: {},
  } as never);
  it('a default posture warns about nothing', () => {
    expect(verifierRiskWarnings(base)).toEqual([]);
  });
  it('each of the four dangerous settings gets its own sentence', () => {
    const t0 = verifierRiskWarnings({ ...base, autoApprove: 't0' });
    expect(t0).toHaveLength(1);
    expect(t0[0]).toMatch(/auto-approve/i);
    const allow = verifierRiskWarnings({ ...base, judge: { models: [], sameFamily: 'allow' } });
    expect(allow[0]).toMatch(/same-family/i);
    const fam = verifierRiskWarnings({ ...base, families: 'a=meta' });
    expect(fam[0]).toMatch(/family override/i);
    const ap = verifierRiskWarnings({ ...base, channelApprovers: 'slack=U1' });
    expect(ap[0]).toMatch(/approve/i);
    expect(
      verifierRiskWarnings({
        ...base,
        autoApprove: 't0',
        judge: { models: [], sameFamily: 'allow' },
        families: 'a=meta',
        channelApprovers: 'slack=U1',
      }),
    ).toHaveLength(4);
  });
  it('the pane renders them', () => {
    expect(paneSource).toContain('verifierRiskWarnings(');
    // F4 X10: the warnings reach the page as warning alerts, not only as a computed list.
    expect(paneSource).toMatch(/risks\.map\(\(r\) => \(\s*<Alert key=\{r\} type="warning"/);
  });
  it('the personality tab shows the switch-off notice as a notification', () => {
    // F4 X8: `switchOffNotice` is pinned above; this pins that its result is shown.
    expect(executionTab).toMatch(
      /if \(notice\)\s*notification\.info\(\{\s*message: 'Only the listed personalities are verified',\s*description: notice,/,
    );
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

  // m6: the loader accepts any retention, prune refuses over 36500 days; the form says why instead of only disabling the buttons.
  it('an age prune refuses is explained, not only disabled', () => {
    expect(pruneAgeError(36_501)).toMatch(/36,500/);
    expect(pruneAgeError(0)).toMatch(/1/);
    expect(pruneAgeError(2.5)).toMatch(/whole/);
    expect(pruneAgeError(30)).toBeNull();
    expect(pruneAgeError(36_500)).toBeNull();
    expect(pruneAgeError(null)).toBeNull();
    expect(paneSource).toContain('pruneAgeError(age)');
  });

  it('pruneAgeError agrees with pruneState at and around the bounds', () => {
    for (const days of [null, -1, 0, 0.5, PRUNE_MIN_DAYS, 30, PRUNE_MAX_DAYS, PRUNE_MAX_DAYS + 1]) {
      expect(pruneAgeError(days) === null).toBe(
        pruneState({ days, preview: null }).canPreview || days === null,
      );
    }
  });

  it('the buttons: no real prune without a preview for the same age, none while pending', () => {
    const ready = pruneState({ days: 30, preview: { days: 30 } });
    expect(pruneControls(ready, false)).toEqual({ previewDisabled: false, pruneDisabled: false });
    expect(pruneControls(ready, true)).toEqual({ previewDisabled: true, pruneDisabled: true });
    const none = pruneState({ days: 30, preview: null });
    expect(pruneControls(none, false)).toEqual({ previewDisabled: false, pruneDisabled: true });
    expect(pruneControls(pruneState({ days: 0, preview: null }), false).previewDisabled).toBe(true);
    expect(paneSource).toContain('controls.pruneDisabled');
    // the Popconfirm AND the Prune button
    expect(paneSource.split('disabled={controls.pruneDisabled}')).toHaveLength(3);
    expect(paneSource).toContain('disabled={controls.previewDisabled}');
  });
  it('after a real run the preview is cleared, so a new preview is needed', () => {
    const out = {
      dryRun: false,
      goals: 1,
      olderThanDays: 30,
      purged: 1,
      keptShared: 0,
      blobsRemoved: 1,
      bytesFreed: 1,
    };
    expect(afterPrune(false, out)).toEqual({ preview: null, result: out });
    expect(afterPrune(true, { ...out, dryRun: true })).toEqual({
      preview: { ...out, dryRun: true },
      result: null,
    });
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
