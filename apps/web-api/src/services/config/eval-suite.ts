import { EVAL_SUITE_DEFAULTS, parseConfigScalar } from '@ethosagent/config';
import type { ConfigGetResult } from './get-result';
import { passBool, passNum, splitList } from './parse';
import type { ConfigUpdateInput } from './update-input';

// `evalSuite.*` read and write sides of ConfigService (plan 02 Task F6). Every default is
// `EVAL_SUITE_DEFAULTS` (packages/config/src/builders/eval-suite.ts), the one owner; nothing here
// restates one. Values are validated on write by `EvalSuiteConfigPatchSchema` (web-contracts) and on
// load by `buildEvalSuiteConfig`, which refuses a bad value. The keys ride the repository's
// passthrough block, so there is no evalSuite-specific serializer: `ConfigRepository.write` quotes
// and orders them like every other flat key (pinned by
// `__tests__/services/config-eval-suite.test.ts`).

const P = 'evalSuite.';

export function readEvalSuite(
  p: Record<string, string>,
  originError: string | null = null,
): ConfigGetResult['evalSuite'] {
  const d = EVAL_SUITE_DEFAULTS;
  const n = (key: string, fallback: number): number => passNum(p, `${P}${key}`, fallback);
  const b = (key: string, fallback: boolean): boolean => passBool(p, `${P}${key}`, fallback);
  const s = (key: string, fallback: string): string => p[`${P}${key}`]?.trim() || fallback;
  const swe = d.public.swebenchVerified;
  const sw = 'public.swebenchVerified.';
  const platform = p[`${P}alert.origin.platform`]?.trim();
  const chatId = p[`${P}alert.origin.chatId`]?.trim();
  const suites = splitList(p[`${P}suites`]);
  return {
    suites: suites.length > 0 ? suites : [...d.suites],
    suiteOptions: [...new Set([...d.suites, ...suites])],
    maxConcurrency: n('maxConcurrency', d.maxConcurrency),
    nightly: {
      enabled: b('nightly.enabled', d.nightly.enabled),
      cron: s('nightly.cron', d.nightly.cron),
      samplePerPersonality: n('nightly.samplePerPersonality', d.nightly.samplePerPersonality),
      budgetUsd: n('nightly.budgetUsd', d.nightly.budgetUsd),
    },
    weekly: {
      enabled: b('weekly.enabled', d.weekly.enabled),
      cron: s('weekly.cron', d.weekly.cron),
      attempts: n('weekly.attempts', d.weekly.attempts),
      budgetUsd: n('weekly.budgetUsd', d.weekly.budgetUsd),
    },
    public: {
      swebenchVerified: {
        enabled: b(`${sw}enabled`, swe.enabled),
        cron: s(`${sw}cron`, swe.cron),
        budgetUsd: n(`${sw}budgetUsd`, swe.budgetUsd),
        registry: p[`${P}${sw}registry`]?.trim() ?? swe.registry,
        graderWorkers: n(`${sw}graderWorkers`, swe.graderWorkers),
        allowDockerSocket: b(`${sw}allowDockerSocket`, swe.allowDockerSocket),
        sample: n(`${sw}sample`, swe.sample),
      },
    },
    alert: {
      // Half a destination does not load (`buildEvalSuiteConfig`), so it does not show either.
      origin:
        platform && chatId
          ? { platform, chatId, botKey: p[`${P}alert.origin.botKey`]?.trim() || null }
          : null,
      onClean: b('alert.onClean', d.alert.onClean),
    },
    originError,
  };
}

type Scalar = string | number | boolean;

/**
 * Per-field merge of an `evalSuite` patch into the passthrough `set` (null clears one key). A value
 * equal to its default clears the key too, so a page Save that echoes the resolved block back does
 * not pin 17 defaults into config.yaml (the same rule `buildEvolutionPatch` applies client-side,
 * done here because the browser holds no default). `alert.origin` is all or nothing.
 */
export function setEvalSuite(
  set: (key: string, v: Scalar | null | undefined) => void,
  setList: (key: string, v: string[] | null | undefined, sep?: string) => void,
  e: NonNullable<ConfigUpdateInput['evalSuite']>,
): void {
  const d = EVAL_SUITE_DEFAULTS;
  const put = (key: string, v: Scalar | null | undefined, fallback: Scalar): void =>
    set(`${P}${key}`, v === fallback ? null : v);
  const sw = 'public.swebenchVerified.';
  const dsw = d.public.swebenchVerified;

  const sameSuites = e.suites?.join(',') === d.suites.join(',');
  setList(`${P}suites`, sameSuites ? null : e.suites, ', ');
  put('maxConcurrency', e.maxConcurrency, d.maxConcurrency);
  put('nightly.enabled', e.nightly?.enabled, d.nightly.enabled);
  put('nightly.cron', e.nightly?.cron, d.nightly.cron);
  put(
    'nightly.samplePerPersonality',
    e.nightly?.samplePerPersonality,
    d.nightly.samplePerPersonality,
  );
  put('nightly.budgetUsd', e.nightly?.budgetUsd, d.nightly.budgetUsd);
  put('weekly.enabled', e.weekly?.enabled, d.weekly.enabled);
  put('weekly.cron', e.weekly?.cron, d.weekly.cron);
  put('weekly.attempts', e.weekly?.attempts, d.weekly.attempts);
  put('weekly.budgetUsd', e.weekly?.budgetUsd, d.weekly.budgetUsd);
  const swe = e.public?.swebenchVerified;
  put(`${sw}enabled`, swe?.enabled, dsw.enabled);
  put(`${sw}cron`, swe?.cron, dsw.cron);
  put(`${sw}budgetUsd`, swe?.budgetUsd, dsw.budgetUsd);
  // null must stay null: `?.trim()` would turn it into undefined, which means "leave as is".
  put(`${sw}registry`, swe?.registry === null ? null : swe?.registry?.trim(), dsw.registry);
  put(`${sw}graderWorkers`, swe?.graderWorkers, dsw.graderWorkers);
  put(`${sw}allowDockerSocket`, swe?.allowDockerSocket, dsw.allowDockerSocket);
  put(`${sw}sample`, swe?.sample, dsw.sample);
  put('alert.onClean', e.alert?.onClean, d.alert.onClean);

  const origin = e.alert?.origin;
  if (origin === null) {
    set(`${P}alert.origin.platform`, null);
    set(`${P}alert.origin.chatId`, null);
    set(`${P}alert.origin.botKey`, null);
  } else if (origin) {
    set(`${P}alert.origin.platform`, origin.platform);
    set(`${P}alert.origin.chatId`, origin.chatId);
    set(`${P}alert.origin.botKey`, origin.botKey?.trim() || null);
  }
}

const ORIGIN_LINE = /^evalSuite\.alert\.origin\.(platform|chatId|botKey):\s*(.*)$/;

/**
 * The Settings read path's seam for a hand-written half origin (U24). `parseConfigYaml` throws on
 * one (`buildEvalSuiteConfig`), which would take the whole page down. Here the three origin lines
 * are dropped from the copy handed to that parser and the reason is returned instead, so Settings
 * loads and shows it. Only `ConfigService.resolveEffective` calls this: the strict loader is
 * unchanged, so eval jobs and the gateway keep refusing the origin (pinned by
 * `__tests__/services/config-eval-suite.test.ts`, 'the strict loader still refuses it').
 */
export function withoutInvalidOrigin(src: string): { src: string; originError: string | null } {
  const found: Record<string, string> = {};
  for (const line of src.split('\n')) {
    const m = ORIGIN_LINE.exec(line);
    if (m?.[1]) found[m[1]] = parseConfigScalar(m[2] ?? '');
  }
  if (Object.keys(found).length === 0 || (found.platform && found.chatId)) {
    return { src, originError: null };
  }
  const missing = found.platform ? 'chatId' : 'platform';
  return {
    src: src
      .split('\n')
      .filter((line) => !ORIGIN_LINE.test(line))
      .join('\n'),
    originError: `evalSuite.alert.origin needs both a platform and a chatId (${missing} is missing).`,
  };
}
