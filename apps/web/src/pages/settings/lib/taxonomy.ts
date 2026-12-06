// The Settings taxonomy — 12 categories in 3 groups, and the sections each one
// holds. plan/phases/settings-navigation.md §4.1, with the two owner amendments
// folded in: `voice / how it talks` leads Voice (it selects pipeline-vs-realtime
// and therefore gates everything under it), and `voice / barge-in` gains a third
// surface, `browser` — since L1, tuned through the same generic
// `voice.bargeIn.<surface>` row as `call`/`satellite` — the per-section split
// of the Voice pane is Phase 5, so this file only records that the section
// exists.
//
// This is the TAXONOMY only: categories → sections. The per-control index
// (`SETTINGS_INDEX`, D8) that drives search, counts and callouts is Phase 2 and
// deliberately does not live here.

import { KEY_CATEGORIES } from './keys-categories';

export type SettingsGroup = 'Agent' | 'Channels' | 'Machine';

export interface SettingsSection {
  /** kebab-case, `&` spelled `and`. The `:section` half of the URL. */
  slug: string;
  label: string;
}

export interface SettingsCategory {
  /** kebab-case. The `:category` half of the URL. */
  slug: string;
  label: string;
  group: SettingsGroup;
  /** Never empty — the first entry is where a bare category URL lands. */
  sections: SettingsSection[];
  /**
   * Rendered only in the desktop build. `DesktopSettings` talks to Electron IPC,
   * so the category has nothing to say in a browser and must not appear there.
   */
  desktopOnly?: boolean;
  /**
   * Operator territory (plan ux-feedback-and-config-clarity B6/§6.4). The rail
   * folds these behind one `▸ Advanced (N) — show operator settings`
   * disclosure. The disclosure toggles a CSS class ONLY — the rows (and the
   * routed panes) stay mounted, because the last toggle that unmounted left
   * two whole categories rendering empty (see components/advanced.tsx).
   */
  advanced?: boolean;
}

function section(slug: string, label: string): SettingsSection {
  return { slug, label };
}

export const SETTINGS_CATEGORIES: readonly SettingsCategory[] = [
  {
    slug: 'general',
    label: 'General',
    group: 'Agent',
    sections: [section('basics', 'basics'), section('onboarding', 'onboarding')],
  },
  {
    slug: 'models',
    label: 'Models & providers',
    group: 'Agent',
    sections: [
      // One list, grouped by provider in chain order — it replaced the
      // separate models table and provider-chain table. The slug stays
      // `models` so existing links still land here.
      section('models', 'providers & models'),
      // The decision layer's providers (plan decision-provider-jev §7): a key
      // and a Test here; each site's mode stays a config.yaml line.
      section('decision-models', 'decision models'),
      section('catalog-and-backends', 'catalog & backends'),
      section('auxiliary-models', 'auxiliary models'),
      section('per-personality-routing', 'per-personality routing'),
    ],
  },
  {
    slug: 'memory',
    label: 'Memory',
    group: 'Agent',
    sections: [
      section('store', 'store'),
      // `memoryApproval.mode` — whether the agent asks before it REMEMBERS.
      // Security & access / approval mode is `approvalMode`, whether it asks
      // before it ACTS. Different keys, different blast radii; they never merge.
      section('approval', 'approval'),
      section('consolidation', 'consolidation'),
      section('capture', 'capture'),
      // `world.*` — the world model's switches. Owner only: the section renders
      // only when `config.get` answered (panes/memory.tsx).
      section('world', 'World'),
    ],
  },
  {
    slug: 'chat',
    label: 'Chat & context',
    group: 'Agent',
    sections: [
      section('display', 'display'),
      section('context', 'context'),
      // The Discord adapter's first-sight channel-history read. Not `context`:
      // that section is the context WINDOW (layering, compaction), while this
      // is how far back one channel adapter reaches before the window exists.
      section('discord', 'Discord'),
    ],
  },
  {
    slug: 'voice',
    advanced: true,
    label: 'Voice',
    group: 'Channels',
    sections: [
      // First, because `voice.tier` picks pipeline vs realtime and every section
      // below it is read through that choice.
      section('how-it-talks', 'how it talks'),
      section('speech-to-text', 'speech-to-text'),
      section('text-to-speech', 'text-to-speech'),
      section('realtime', 'realtime'),
      // Three surfaces: call, satellite, and browser — the last carrying the
      // five `display.voice_*` sliders that endpoint in this browser.
      section('barge-in', 'barge-in'),
      // Global — one filler line and one tick cadence for every lane, unlike
      // barge-in's per-surface split (the gap it covers, a silent tool call,
      // is the same gap on the phone, the satellite and the browser).
      section('tool-call-filler', 'tool-call filler'),
      section('trunk', 'trunk'),
      section('livekit', 'LiveKit'),
      section('numbers', 'numbers'),
      section('hardening', 'hardening'),
      section('wake-routes', 'wake routes'),
      section('channels-that-speak', 'channels that speak'),
      section('voice-notes', 'voice notes'),
      section('call-appearance', 'call appearance'),
    ],
  },
  {
    slug: 'automation',
    advanced: true,
    label: 'Automation',
    group: 'Channels',
    sections: [
      section('quick-commands', 'quick commands'),
      section('channel-toolsets', 'channel toolsets'),
      section('scheduled-passes', 'scheduled passes'),
      // The brake on automatic member restarts. Nothing here is scheduled and
      // nothing is per-channel, so it earns a heading rather than being
      // averaged into `scheduled-passes`.
      section('team-supervisor', 'team supervisor'),
      // The constitution `initiatives` block: owner-only operator ceilings and
      // the kill switch. Per-personality settings live on the personality's
      // Initiatives tab.
      section('initiatives', 'initiatives'),
      // The constitution `missions` block: the kill switch and the operator ceilings on every mission.
      section('missions', 'missions'),
      // Harness evolution: the search budget and held-out gate. Per-personality opt-in lives on the
      // personality editor's Learning tab, not here.
      section('evolution', 'Evolution'),
      // The eval suite's scheduled runs, their budgets and where alerts go. Evals are scheduled jobs of
      // a sort, but this is where scheduled passes live; the Background jobs pane is something else.
      section('eval-suite', 'eval suite'),
    ],
  },
  {
    slug: 'jobs',
    advanced: true,
    label: 'Background jobs',
    group: 'Channels',
    sections: [
      section('limits', 'limits'),
      section('budgets', 'budgets'),
      section('lifecycle', 'lifecycle'),
    ],
  },
  {
    slug: 'data',
    advanced: true,
    label: 'Data & retention',
    group: 'Machine',
    sections: [section('rules', 'rules'), section('built-in-defaults', 'built-in defaults')],
  },
  {
    slug: 'security',
    label: 'Security & access',
    group: 'Machine',
    sections: [
      // First: the most safety-relevant control in the product, and what someone
      // hunting for "stop asking me every time" is actually looking for.
      section('approval-mode', 'approval mode'),
      // The one-hour grants an always-ask tool can get instead of "always"
      // (reach-and-containment 3b) — listed with a Revoke button.
      section('approval-leases', 'approval leases'),
      section('named-secrets', 'named secrets'),
      section('logins', 'logins'),
      section('web-search-defaults', 'web-search defaults'),
      // The ceiling on bytes an untrusted sender can push through a channel.
      // Not a secret, not an approval, not a search default.
      section('inbound-media', 'inbound media'),
      // Who signs in to THIS web UI (web-auth-bootstrap D18): the instance's
      // auth state and the reset entry point. Next to api-keys because both
      // are about access to the instance, and not merged into it: api-keys
      // are bearer credentials for external clients, this is the human one.
      section('access', 'access'),
      section('api-keys', 'API keys'),
      section('shared-links', 'shared links'),
      section('a2a', 'A2A'),
    ],
  },
  {
    // The whole secrets vault, masked, read through `rpc.keys.*`. Next to
    // Security & access because it is the same kind of decision, and NOT
    // merged into it: that category's named-secrets table owns three refs the
    // web_search picker binds by name, while this one is the inventory of
    // every ref there is. Its sections are the service's own categories, in
    // the service's own order, so the rail and the page cannot disagree about
    // what exists.
    slug: 'keys',
    label: 'Keys & secrets',
    group: 'Machine',
    // Derived from `KEY_CATEGORIES`, which derives from the contract's
    // `KEY_CATEGORY_IDS` — one canonical list, so the rail, the page and the
    // service cannot disagree about which categories exist.
    sections: KEY_CATEGORIES.map((c) => section(c.id, c.label)),
  },
  {
    slug: 'developer',
    advanced: true,
    label: 'Developer',
    group: 'Machine',
    sections: [
      section('debug', 'debug'),
      section('logs', 'logs'),
      // The sandbox, the browser tool and the tool loop itself. None of the
      // three is a debug affordance, a log knob or an escape hatch: they are
      // the budgets a tool call runs inside, so they get their own section
      // rather than being averaged into `escape-hatches`.
      section('tool-execution', 'tool execution'),
      section('escape-hatches', 'escape hatches'),
    ],
  },
  {
    // Where this machine's execution tools RUN — the single remote target
    // (plan/phases/remote-execution-routing.md §6, D2). Machine group: a host,
    // a key path and a workdir are what an operator sets once for this
    // deployment, not what an agent IS. Which personalities route to it is
    // identity and lives on the personality (`execution:`), not here.
    slug: 'execution',
    advanced: true,
    label: 'Execution',
    group: 'Machine',
    sections: [
      section('status', 'status'),
      section('remote-target', 'remote target'),
      // The computer-use desktop container (plan 08 §Config surfaces). Not the
      // Desktop category below, which is the Ethos desktop shell.
      section('desktop', 'desktop'),
      // Cloud sandbox providers and their policy (plan 08-sandbox-providers Task 0.10).
      section('sandbox', 'sandbox'),
      // Verifier-first goals: how goal checks run and who judges them. Per-personality opt-in lives on the
      // personality editor's Execution tab, not here.
      section('goal-verifier', 'goal verification'),
    ],
  },
  {
    // Local archives of `~/.ethos`, and the identity-only restore
    // (plan/phases/agent-state-backup.md §5, D6). Machine group: what this
    // machine holds and how it is copied off, not what the agent is.
    slug: 'backup',
    advanced: true,
    label: 'Backup',
    group: 'Machine',
    sections: [
      section('status', 'status'),
      section('archives', 'archives'),
      section('schedule', 'schedule'),
    ],
  },
  {
    slug: 'desktop',
    advanced: true,
    label: 'Desktop',
    group: 'Machine',
    desktopOnly: true,
    sections: [
      section('connection', 'connection'),
      section('storage', 'storage'),
      section('retention', 'retention'),
      section('keychain-and-auth', 'keychain & auth'),
    ],
  },
];

export const SETTINGS_GROUPS: readonly SettingsGroup[] = ['Agent', 'Channels', 'Machine'];

/** The categories a given build may address. Desktop is absent on web. */
export function visibleCategories(desktop: boolean): SettingsCategory[] {
  return SETTINGS_CATEGORIES.filter((c) => desktop || !c.desktopOnly);
}

export function findCategory(
  slug: string | undefined,
  categories: readonly SettingsCategory[] = SETTINGS_CATEGORIES,
): SettingsCategory | undefined {
  return categories.find((c) => c.slug === slug);
}

/** The URL a rail row points at: the category's first section. */
export function categoryHref(category: SettingsCategory): string {
  return `/settings/${category.slug}/${category.sections[0]?.slug ?? ''}`;
}
