// The `evalSuite` block of the Settings form (plan 02 Task F6): its shape, the load from
// `config.get` and the page-Save patch. `config.get` returns the block RESOLVED against the config
// builder's `EVAL_SUITE_DEFAULTS` (the one owner), so nothing in the browser restates a default: an
// absent key renders the builder's default because the server already filled it in. The server
// clears a key whose value equals its default (`setEvalSuite`, apps/web-api), so echoing the
// resolved block back on every page Save does not pin defaults into config.yaml.

import type { EvalSuiteConfigPatch, EvalSuiteConfigView } from '@ethosagent/web-contracts';

/** `alert.origin`, as three form fields. `platform: ''` is "None": no destination. */
export interface EvalOriginFormValues {
  platform: string;
  chatId: string;
  /** '' = the platform's only bot, or its default one. */
  botKey: string;
}

export interface EvalSuiteFormValues {
  suites: string[];
  maxConcurrency: number | null;
  nightly: {
    enabled: boolean;
    cron: string;
    samplePerPersonality: number | null;
    budgetUsd: number | null;
  };
  weekly: { enabled: boolean; cron: string; attempts: number | null; budgetUsd: number | null };
  public: {
    swebenchVerified: {
      enabled: boolean;
      cron: string;
      budgetUsd: number | null;
      registry: string;
      graderWorkers: number | null;
      allowDockerSocket: boolean;
      sample: number | null;
    };
  };
  alert: { origin: EvalOriginFormValues; onClean: boolean };
}

export function evalSuiteFormValues(c: EvalSuiteConfigView): EvalSuiteFormValues {
  return {
    suites: [...c.suites],
    maxConcurrency: c.maxConcurrency,
    nightly: { ...c.nightly },
    weekly: { ...c.weekly },
    public: { swebenchVerified: { ...c.public.swebenchVerified } },
    alert: {
      origin: {
        platform: c.alert.origin?.platform ?? '',
        chatId: c.alert.origin?.chatId ?? '',
        botKey: c.alert.origin?.botKey ?? '',
      },
      onClean: c.alert.onClean,
    },
  };
}

// Not `strOrNull` from `./config-types`: that module reaches `rpc.ts` (Vite's `import.meta.env`), and
// this file is imported by the web-api's page-path test, whose program has no Vite types.
/** '' / whitespace → null: clear the key, so its default applies. */
function strOrNull(s: string): string | null {
  const t = s.trim();
  return t ? t : null;
}

export type EvalSuitePatchResult =
  | { ok: true; patch: EvalSuiteConfigPatch }
  | { ok: false; error: string };

/**
 * The page-Save patch. `None` (platform '') sends `origin: null`, which clears platform, chat id and
 * bot key together; a platform without a chat id is refused here rather than sent half-formed
 * (`EvalSuiteConfigPatchSchema` would refuse it too, but as an opaque 400).
 */
export function buildEvalSuitePatch(v: EvalSuiteFormValues): EvalSuitePatchResult {
  if (v.suites.length === 0) {
    return { ok: false, error: 'Eval suite: pick at least one suite to run.' };
  }
  const platform = v.alert.origin.platform.trim();
  const chatId = v.alert.origin.chatId.trim();
  if (platform && !chatId) {
    return { ok: false, error: 'Eval alerts: a platform needs a chat id.' };
  }
  const swe = v.public.swebenchVerified;
  return {
    ok: true,
    patch: {
      suites: v.suites,
      maxConcurrency: v.maxConcurrency ?? null,
      nightly: {
        enabled: v.nightly.enabled,
        cron: strOrNull(v.nightly.cron),
        samplePerPersonality: v.nightly.samplePerPersonality ?? null,
        budgetUsd: v.nightly.budgetUsd ?? null,
      },
      weekly: {
        enabled: v.weekly.enabled,
        cron: strOrNull(v.weekly.cron),
        attempts: v.weekly.attempts ?? null,
        budgetUsd: v.weekly.budgetUsd ?? null,
      },
      public: {
        swebenchVerified: {
          enabled: swe.enabled,
          cron: strOrNull(swe.cron),
          budgetUsd: swe.budgetUsd ?? null,
          registry: strOrNull(swe.registry),
          graderWorkers: swe.graderWorkers ?? null,
          allowDockerSocket: swe.allowDockerSocket,
          sample: swe.sample ?? null,
        },
      },
      alert: {
        origin: platform ? { platform, chatId, botKey: strOrNull(v.alert.origin.botKey) } : null,
        onClean: v.alert.onClean,
      },
    },
  };
}
