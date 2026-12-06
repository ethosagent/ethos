import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import { buildConfigPatch } from '../lib/build-config-patch';
import { botOptions, originErrors, platformOptions } from '../lib/eval-origin';
import { buildEvalSuitePatch, evalSuiteFormValues } from '../lib/eval-suite-form';
import type { FormShape } from '../lib/form-shape';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { EvalSuiteSection } from '../panes/automation-eval-suite';
import { configGetFixture } from './config-get-fixture';
import { completeStore, emptyRows } from './settings-store-fixture';

// plan 02 Task F6: every `evalSuite.*` key has a labelled Settings control, an index row and a place
// in the page-Save patch. Source-text technique for "has a Form.Item" (apps/web has no jsdom), static
// markup for "renders the default", pure functions for the patch.

const KEYS = [
  'suites',
  'maxConcurrency',
  'nightly.enabled',
  'nightly.cron',
  'nightly.samplePerPersonality',
  'nightly.budgetUsd',
  'weekly.enabled',
  'weekly.cron',
  'weekly.attempts',
  'weekly.budgetUsd',
  'public.swebenchVerified.enabled',
  'public.swebenchVerified.cron',
  'public.swebenchVerified.budgetUsd',
  'public.swebenchVerified.registry',
  'public.swebenchVerified.graderWorkers',
  'public.swebenchVerified.allowDockerSocket',
  'public.swebenchVerified.sample',
  // `evalSuite.alert.origin` is three fields: platform, chat id, optional bot key.
  'alert.origin.platform',
  'alert.origin.chatId',
  'alert.origin.botKey',
  'alert.onClean',
].map((k) => `evalSuite.${k}`);

const panes = join(import.meta.dirname, '..', 'panes');
const paneSource = readdirSync(panes)
  .filter((f) => f.endsWith('.tsx'))
  .map((f) => readFileSync(join(panes, f), 'utf8'))
  .join('\n');

describe('every evalSuite key has a Settings control', () => {
  it.each(KEYS)('%s is an automation / eval-suite page-Save row with a named Form.Item', (key) => {
    const row = SETTINGS_INDEX.find((e) => e.key === key);
    expect(row, `no SETTINGS_INDEX row for ${key}`).toBeDefined();
    expect(row?.category).toBe('automation');
    expect(row?.section).toBe('eval-suite');
    expect(row?.saves).toBe('page');
    expect(row?.stateBacked).toBeUndefined();
    expect(row?.formName).toBe(key);
    const literal = `name={[${key
      .split('.')
      .map((s) => `'${s}'`)
      .join(', ')}]}`;
    expect(paneSource, `no Form.Item for ${key}`).toContain(literal);
    // The honesty rule in applies.ts: nothing re-reads this block live, so the claim is the safe one.
    expect(SETTING_APPLIES[key]).toBe('gateway-restart');
  });

  it('has exactly one index row per control, and none stateBacked', () => {
    const rows = SETTINGS_INDEX.filter((e) => e.section === 'eval-suite');
    expect(rows.map((r) => r.key).sort()).toEqual([...KEYS].sort());
  });
});

function html(config = configGetFixture().evalSuite, seed?: (c: QueryClient) => void): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  seed?.(client);
  const initial = { evalSuite: evalSuiteFormValues(config) };
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        AntApp,
        null,
        createElement(
          Form,
          { initialValues: initial },
          createElement(EvalSuiteSection, {
            suiteOptions: config.suiteOptions,
            originError: config.originError,
          }),
        ),
      ),
    ),
  );
}

// `configGetFixture().evalSuite` is what `config.get` answers for an absent block: the server resolves
// it against `EVAL_SUITE_DEFAULTS`, and `apps/web-api/src/__tests__/services/config-eval-suite.test.ts`
// ('an absent block reads as the builder defaults') pins that, so the browser holds no default.
describe('the section renders the builder defaults when the block is absent', () => {
  const d = configGetFixture().evalSuite;
  const out = html();

  it('shows every default', () => {
    expect(out).toContain('id="eval-suite"');
    expect(out).toContain(`value="${d.maxConcurrency}"`);
    expect(out).toContain(`value="${d.nightly.cron}"`);
    expect(out).toContain(`value="${d.weekly.cron}"`);
    expect(out).toContain(`value="${d.public.swebenchVerified.cron}"`);
    expect(out).toContain(`value="${d.nightly.samplePerPersonality}"`);
    expect(out).toContain(`value="${d.weekly.attempts}"`);
    expect(out).toContain(`value="${d.public.swebenchVerified.graderWorkers}"`);
    for (const id of d.suites) expect(out).toContain(`value="${id}"`);
  });

  it('shows the three scheduled switches off', () => {
    expect(out.match(/role="switch"[^>]*aria-checked="false"/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it('lists the suites as a checklist, all default ones ticked', () => {
    expect(out).toContain('type="checkbox"');
    expect(out.match(/ant-checkbox-checked/g)?.length).toBe(d.suites.length);
  });

  it('keeps the SWE-bench controls in a collapsed group, with the note', () => {
    expect(out).toContain('Public suites');
    expect(out).toContain('Runs monthly when enabled.');
    expect(out).not.toContain('not scheduled yet');
    // Rendered (so search and the patch see them) but collapsed.
    expect(out).toContain('ant-collapse-item');
    expect(out).not.toContain('ant-collapse-item-active');
    expect(out).toContain('evalSuite.public.swebenchVerified.registry');
  });
});

describe('the SWE-bench controls (plan 02b S6)', () => {
  const out = html();

  it('has the Docker socket switch with the root-equivalent danger help', () => {
    expect(out).toContain(
      'Mounts the Docker socket into the SWE-bench grader; this is root-equivalent on this machine.',
    );
    expect(out).toContain('evalSuite.public.swebenchVerified.allowDockerSocket');
  });

  it('has a sample input where 0 means every imported instance', () => {
    expect(out).toContain('evalSuite.public.swebenchVerified.sample');
    expect(out).toContain('0 = every imported instance');
    expect(paneSource).toMatch(/'sample'\]\}[\s\S]*?min=\{0\}/);
  });

  it('keeps public suite ids out of the suites checklist (D5)', () => {
    const config = configGetFixture().evalSuite;
    const withPublic = html({
      ...config,
      suites: [...config.suites, 'swebench-verified'],
      suiteOptions: [...config.suiteOptions, 'swebench-verified'],
    });
    expect(withPublic).not.toContain('value="swebench-verified"');
    for (const id of config.suiteOptions) expect(withPublic).toContain(`value="${id}"`);
  });

  it('saves both keys in the patch, and null clears sample', () => {
    const v = evalSuiteFormValues(configGetFixture().evalSuite);
    v.public.swebenchVerified.allowDockerSocket = true;
    v.public.swebenchVerified.sample = 0;
    const built = buildEvalSuitePatch(v);
    expect(built.ok && built.patch.public?.swebenchVerified).toMatchObject({
      allowDockerSocket: true,
      sample: 0,
    });
    v.public.swebenchVerified.sample = null;
    const cleared = buildEvalSuitePatch(v);
    expect(cleared.ok && cleared.patch.public?.swebenchVerified?.sample).toBeNull();
  });
});

describe('the section copy', () => {
  const out = html();

  it('says defaults are not written to config.yaml', () => {
    expect(out).toContain(
      'Values equal to the default aren&#x27;t written to config.yaml, so they follow future default changes.',
    );
  });

  it('uses the plan wording for the limits, schedules and destination', () => {
    expect(out).toContain('Upper limit on eval attempts running at once.');
    expect(out).toContain(
      'A sampled run every night. Skipped on the weekly run&#x27;s day. Off by default.',
    );
    expect(out).toContain(
      'A full run every week; the baseline for regression alerts. Off by default.',
    );
    expect(out).toContain(
      'USD cap for one run. No new attempt starts once projected spend would exceed it; the run ends budget-stopped.',
    );
    expect(out).toContain('Also limits the sample size.');
    expect(out).toContain('results stay in `ethos status` and the CLI');
    expect(out).not.toContain('digest');
    expect(out).not.toContain('dashboard');
  });

  it('shows an invalid stored origin inline, and none when it is valid', () => {
    const bad = html({ ...configGetFixture().evalSuite, originError: 'chatId is missing.' });
    expect(bad).toContain('Alert channel in config.yaml is invalid: chatId is missing.');
    expect(out).not.toContain('Alert channel in config.yaml is invalid');
  });
});

describe('the alert destination pickers', () => {
  const platforms = [
    { id: 'telegram', configured: true, fields: {} },
    { id: 'slack', configured: true, fields: {} },
    { id: 'discord', configured: false, fields: {} },
    { id: 'email', configured: false, fields: {} },
    { id: 'whatsapp', configured: false, fields: {} },
  ] as const;

  it('offers None plus the configured platforms only', () => {
    expect(platformOptions(platforms, '').map((o) => o.value)).toEqual(['', 'telegram', 'slack']);
  });

  it('keeps a stored platform that is no longer configured, labelled', () => {
    const options = platformOptions(platforms, 'discord');
    expect(options.at(-1)).toEqual({ value: 'discord', label: 'discord (not configured)' });
  });

  it('lists the platform bots, and a stored key that is not one of them', () => {
    expect(botOptions(['ops', 'dev'], 'dev').map((o) => o.value)).toEqual(['ops', 'dev']);
    expect(botOptions(['ops'], 'gone').at(-1)?.label).toContain('not a configured bot');
  });

  it('while the lists load, shows the stored platform and bot plainly, not as unconfigured', () => {
    expect(platformOptions(undefined, 'telegram')).toEqual([
      { value: '', label: 'None' },
      { value: 'telegram', label: 'telegram' },
    ]);
    expect(botOptions(null, 'ops')).toEqual([{ value: 'ops', label: 'ops' }]);
  });

  it('refuses a platform without a chat id, and a bot that is not on the platform', () => {
    const origin = { platform: 'telegram', chatId: '', botKey: 'nope' };
    expect(originErrors(origin, ['ops'])).toEqual({
      chatId: 'A platform needs a chat id.',
      botKey: '"nope" is not one of telegram\'s bots.',
    });
    expect(originErrors({ ...origin, chatId: '-100', botKey: 'ops' }, ['ops'])).toEqual({});
  });

  it('requires a bot only when the platform has several; one bot is optional', () => {
    const base = { platform: 'slack', chatId: 'C1', botKey: '' };
    expect(originErrors(base, ['only'])).toEqual({});
    expect(originErrors(base, ['a', 'b']).botKey).toContain('several bots');
    // Unloaded or bot-less platforms are not guessed at.
    expect(originErrors(base, null)).toEqual({});
  });

  it('checks nothing for None', () => {
    expect(originErrors({ platform: '', chatId: '', botKey: 'stale' }, ['a'])).toEqual({});
  });
});

describe('the page-Save patch', () => {
  const values = () => evalSuiteFormValues(configGetFixture().evalSuite);

  it('None clears the origin: null, never a partial object', () => {
    const v = values();
    v.alert.origin = { platform: '', chatId: 'left-over', botKey: 'stale' };
    const r = buildEvalSuitePatch(v);
    if (!r.ok) throw new Error(r.error);
    expect(r.patch.alert?.origin).toBeNull();
  });

  it('a chosen platform sends all of it together, a blank bot key as null', () => {
    const v = values();
    v.alert.origin = { platform: 'telegram', chatId: ' -100123 ', botKey: '' };
    const r = buildEvalSuitePatch(v);
    if (!r.ok) throw new Error(r.error);
    expect(r.patch.alert?.origin).toEqual({
      platform: 'telegram',
      chatId: '-100123',
      botKey: null,
    });
  });

  it('refuses a platform with no chat id instead of sending half a destination', () => {
    const v = values();
    v.alert.origin = { platform: 'slack', chatId: '  ', botKey: '' };
    const r = buildEvalSuitePatch(v);
    expect(r.ok).toBe(false);
  });

  it('refuses an empty suite checklist rather than letting the default quietly apply', () => {
    const v = values();
    v.suites = [];
    expect(buildEvalSuitePatch(v).ok).toBe(false);
  });

  it('a cleared number or cron clears the key (null), so its default applies', () => {
    const v = values();
    v.maxConcurrency = null;
    v.nightly.cron = '  ';
    const r = buildEvalSuitePatch(v);
    if (!r.ok) throw new Error(r.error);
    expect(r.patch.maxConcurrency).toBeNull();
    expect(r.patch.nightly?.cron).toBeNull();
  });
});

describe('a store without the block', () => {
  it('emits no evalSuite key at all, and no null for it', () => {
    const store = completeStore();
    delete (store as Partial<FormShape>).evalSuite;
    const result = buildConfigPatch(store, emptyRows(), undefined);
    if (!result.ok) throw new Error(result.error);
    expect('evalSuite' in result.patch).toBe(false);
    expect(JSON.stringify(result.patch)).not.toContain('evalSuite');
  });

  it('buildConfigPatch carries allowDockerSocket and sample like the other keys', () => {
    const store = completeStore();
    if (store.evalSuite === undefined) throw new Error('fixture has no evalSuite');
    store.evalSuite.public.swebenchVerified.allowDockerSocket = true;
    store.evalSuite.public.swebenchVerified.sample = 0;
    const result = buildConfigPatch(store, emptyRows(), undefined);
    if (!result.ok) throw new Error(result.error);
    expect(result.patch.evalSuite?.public?.swebenchVerified).toMatchObject({
      allowDockerSocket: true,
      sample: 0,
    });
    store.evalSuite.public.swebenchVerified.sample = null;
    const cleared = buildConfigPatch(store, emptyRows(), undefined);
    if (!cleared.ok) throw new Error(cleared.error);
    expect(cleared.patch.evalSuite?.public?.swebenchVerified?.sample).toBeNull();
  });

  it('with the block present, sends it with the origin cleared as null', () => {
    const result = buildConfigPatch(completeStore(), emptyRows(), undefined);
    if (!result.ok) throw new Error(result.error);
    expect(result.patch.evalSuite?.alert?.origin).toBeNull();
    expect(result.patch.evalSuite?.nightly?.enabled).toBe(false);
  });
});
