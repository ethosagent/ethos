import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { buildEvolutionPatch, evolutionFormValues } from '../lib/evolution-form';
import { SETTINGS_INDEX } from '../lib/settings-index';

// plan 05 Task F4: every `evolution.*` key has a labelled control, `evolution.personalities` is the
// personality editor's switch (not a Settings row), and the page Save never touches the list.
// Source-text technique, like settings-index-coverage.test.ts: apps/web has no jsdom.

const KEYS = [
  'enabled',
  'evalMode',
  'mutatorModel',
  'maxGenerations',
  'childrenPerGeneration',
  'smokeTasks',
  'maxTrainTasks',
  'maxCostUsdPerGeneration',
  'maxCostUsdPerRun',
  'patience',
  'heldout.perRun',
  'heldout.maxQueriesPerVersion',
  'heldout.minDelta',
  'heldout.minVerifiedShare',
  'heldout.maxCostRatio',
].map((k) => `evolution.${k}`);

const panes = join(import.meta.dirname, '..', 'panes');
const personalities = join(import.meta.dirname, '..', '..', 'personalities');
const read = (p: string): string => readFileSync(p, 'utf8');
const paneSource = readdirSync(panes)
  .filter((f) => f.endsWith('.tsx'))
  .map((f) => read(join(panes, f)))
  .join('\n');

describe('every evolution config key has a control', () => {
  it.each(KEYS)('%s is an automation / evolution row with a named Form.Item', (key) => {
    const row = SETTINGS_INDEX.find((e) => e.key === key);
    expect(row, `no SETTINGS_INDEX row for ${key}`).toBeDefined();
    expect(row?.category).toBe('automation');
    expect(row?.section).toBe('evolution');
    expect(row?.stateBacked).toBeUndefined();
    expect(row?.formName).toBe(key);
    const literal = `name={[${key
      .split('.')
      .map((s) => `'${s}'`)
      .join(', ')}]}`;
    expect(paneSource).toContain(literal);
    // Re-read per `evolution.*` RPC and per `ethos harness` command, never by an in-flight run (applies.ts).
    expect(SETTING_APPLIES[key]).toBe('live');
  });

  it('evolution.personalities has no Settings row', () => {
    expect(SETTINGS_INDEX.some((e) => e.key === 'evolution.personalities')).toBe(false);
    expect(SETTINGS_INDEX.filter((e) => e.section === 'evolution')).toHaveLength(KEYS.length);
  });

  it('the page Save patch carries every key and omits personalities', () => {
    const patch = buildEvolutionPatch(
      evolutionFormValues({
        enabled: true,
        personalities: ['coder'],
        evalMode: 'dry',
        mutatorModel: '',
        maxGenerations: 9,
        childrenPerGeneration: 2,
        smokeTasks: 5,
        maxTrainTasks: 40,
        maxCostUsdPerGeneration: 2,
        maxCostUsdPerRun: 10,
        patience: 3,
        heldout: {
          perRun: 2,
          maxQueriesPerVersion: 20,
          minDelta: 0.03,
          minVerifiedShare: 0.7,
          maxCostRatio: 1.25,
        },
      }),
    );
    expect(Object.keys(patch)).not.toContain('personalities');
    expect(patch.enabled).toBe(true);
    expect(patch.maxGenerations).toBe(9);
    // A value equal to its default clears the key, so config.yaml does not pin defaults.
    expect(patch.patience).toBeNull();
    expect(patch.heldout?.minDelta).toBeNull();
    expect(patch.mutatorModel).toBeNull();
  });
});

describe('the Learning tab owns the evolution switch', () => {
  const learning = read(join(personalities, 'LearningTab.tsx'));
  it('has the label, reads the list and refuses a built-in', () => {
    expect(learning).toContain('Evolve this personality');
    expect(learning).toContain('evolution.personalities');
    expect(learning).toContain('disabled={state.disabled}');
  });
  it('is mounted on tab key learning, labelled Learning; there is no tab key evolution', () => {
    const modal = read(join(personalities, 'EditModal.tsx'));
    expect(modal).toMatch(/key: 'learning',\s*label: 'Learning'/);
    expect(modal).not.toMatch(/key: 'evolution'/);
  });
  it('the Lineage and Initiatives tabs do not carry the switch', () => {
    expect(read(join(personalities, 'LineageTab.tsx'))).not.toContain('Evolve this personality');
    expect(read(join(personalities, 'InitiativesTab.tsx'))).not.toContain(
      'Evolve this personality',
    );
  });
});
