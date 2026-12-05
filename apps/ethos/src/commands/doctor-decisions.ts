import {
  DECISIONS_API_KEY_REF,
  describeDecisionSiteDowngrade,
  type EthosConfig,
  resolveDecisionsConfig,
} from '@ethosagent/config';
import type { CharacterSheetDecisionSite } from '@ethosagent/personalities';
import type { PersonalityConfig, SecretsResolver } from '@ethosagent/types';
import {
  checkDockerSandbox,
  type DockerSandboxReport,
  resolveCharacterSheetDecisions,
} from '@ethosagent/wiring';
import { c } from './doctor-shared';

// The checks moved to `@ethosagent/wiring` (runtime-diagnostics.ts) so `ethos doctor` and the
// `diagnose` tool share them (plan actionable-failures L2.1); re-exported so doctor's surface is unchanged.
export { checkDockerSandbox, type DockerSandboxReport };

/**
 * The decision layer as `ethos doctor` reports it (plan decision-provider-jev
 * §7 / D7 / C4; plan decision-provider-personality §8): which provider and
 * which HOST data is sent to, then — per personality that declares a
 * `decisions` block — which sites run and why a site runs less than it asked
 * for. Each personality row is `resolveCharacterSheetDecisions`
 * (packages/wiring/src/decision-diagnostics.ts), the function the character
 * sheet renders `## Decisions` from, so doctor and the sheet cannot disagree.
 *
 * Personalities with no `decisions` block are not listed. With no
 * `decisions.provider` and no personality declaring one, the text form prints
 * nothing (today's behaviour).
 *
 * Known limitations, stated rather than implied:
 * - An invalid site mode in a personality's config.yaml (PD12) is NOT
 *   reported: the personality loader (`buildDecisionsConfig` in
 *   extensions/personalities/src/config-builders.ts) drops it silently, so the site
 *   reads as undeclared (`off`) here and on the character sheet.
 */
export interface DecisionLayerReport {
  configured: boolean;
  provider?: string;
  /** `new URL(decisions.baseUrl).host` — where request bodies go. */
  host?: string;
  model?: string;
  /** The vault ref the API key is read from, and whether a value is stored there. */
  apiKeyRef?: string;
  apiKeyPresent?: boolean;
  /** One row per personality that declares a `decisions` block, sorted by id. */
  personalities: DecisionPersonalityReport[];
  /** The ⚠ lines, uncoloured, in the order the text form prints them. */
  warnings: string[];
}

export interface DecisionPersonalityReport {
  id: string;
  /** The personality's `decisions.provider`, verbatim. */
  provider?: string;
  /** The operator configured that provider on this machine. */
  configured: boolean;
  sites: CharacterSheetDecisionSite[];
}

/** One site as a doctor row shows it: `injection shadow`, R6's sentence, or `x shadow → off`. */
function decisionSiteText(s: CharacterSheetDecisionSite): string {
  if (s.reason === 'threshold-missing') {
    return `${s.site} ${describeDecisionSiteDowngrade(s.missingThresholds)}`;
  }
  if (s.effective !== s.requested) return `${s.site} ${s.requested} → ${s.effective}`;
  return `${s.site} ${s.requested}`;
}

export async function checkDecisionLayer(
  config: EthosConfig | null,
  secrets: Pick<SecretsResolver, 'get'>,
  personalities: readonly PersonalityConfig[] = [],
): Promise<DecisionLayerReport> {
  const warnings: string[] = [];
  const rows: DecisionPersonalityReport[] = [];
  const globalProvider = config?.decisions?.provider;
  for (const p of [...personalities].sort((a, b) => a.id.localeCompare(b.id))) {
    const d = await resolveCharacterSheetDecisions(p, config, secrets);
    if (!d) continue;
    const sites = [...d.sites];
    rows.push({
      id: p.id,
      ...(d.provider !== undefined ? { provider: d.provider } : {}),
      configured: d.configured,
      sites,
    });
    const enabled = sites.filter((s) => s.requested !== 'off').map((s) => s.site);
    if (d.provider !== undefined && !d.configured) {
      warnings.push(
        `decisions: ${p.id} names decision model "${d.provider}", but ~/.ethos/config.yaml ` +
          (globalProvider ? `configures "${globalProvider}"` : 'has no decisions.provider') +
          ' — its sites run off.',
      );
    } else if (d.provider === undefined && enabled.length > 0) {
      warnings.push(
        `decisions: ${p.id} enables ${enabled.join(', ')} but names no decisions.provider — ` +
          'its sites run off. Add decisions.provider to its config.yaml.',
      );
    }
    const approver = sites.find((s) => s.site === 'approver');
    if (approver?.inertApprovalMode !== undefined) {
      warnings.push(
        `decisions: ${p.id} enables the approver site, but approvalMode is ` +
          `${approver.inertApprovalMode} — the approver runs only under smart.`,
      );
    }
  }

  if (!config?.decisions) {
    return { configured: false, personalities: rows, warnings };
  }
  const r = resolveDecisionsConfig(config.decisions);
  const key = await secrets.get(DECISIONS_API_KEY_REF).catch(() => null);
  const apiKeyPresent = key !== null && key.trim().length > 0;
  // plan §7: with no key stored every site runs today's path — say which ref.
  if (!apiKeyPresent) {
    warnings.push(
      `decisions: no key at vault ref ${DECISIONS_API_KEY_REF} — every site runs today's path.`,
    );
  }
  return {
    configured: true,
    provider: r.provider,
    // `buildDecisionsConfig` only keeps a baseUrl `new URL` accepts.
    host: new URL(r.baseUrl).host,
    model: r.model,
    apiKeyRef: DECISIONS_API_KEY_REF,
    apiKeyPresent,
    personalities: rows,
    warnings,
  };
}

/** The Config-section lines for {@link checkDecisionLayer}; empty when there is nothing to say. */
export function decisionLayerLines(report: DecisionLayerReport): string[] {
  if (!report.configured && report.personalities.length === 0) return [];
  const lines = [
    report.configured
      ? `     decisions:   ${report.provider} → ${report.host} · model ${report.model}`
      : '     decisions:   no decisions.provider in config.yaml',
  ];
  const width = Math.max(...report.personalities.map((p) => p.id.length)) + 1;
  for (const p of report.personalities) {
    const enabled = p.sites.filter((s) => s.requested !== 'off');
    const text =
      enabled.length > 0 ? enabled.map(decisionSiteText).join(' · ') : 'no sites enabled';
    lines.push(`                  ${`${p.id}:`.padEnd(width)} ${text}`);
  }
  for (const w of report.warnings) {
    const fix = w.startsWith('decisions: no key at vault ref')
      ? ` ${c.dim}ethos secrets set ${report.apiKeyRef} <value>${c.reset}`
      : '';
    lines.push(`  ${c.yellow}⚠${c.reset}  ${w}${fix}`);
  }
  return lines;
}

/** The Config-section lines for {@link checkDockerSandbox}; empty when nothing runs in docker. */
export function dockerSandboxLines(report: DockerSandboxReport): string[] {
  const routing = [
    ...(report.routed ?? []).map((r) => `     sandbox for: ${r}`),
    ...(report.notRouted ?? []).map((h) => `  ${c.yellow}⚠${c.reset}  ${h}`),
  ];
  if (report.dockerPersonalities.length === 0) return routing;
  const who = report.dockerPersonalities.join(', ');
  const daemon = report.daemon
    ? report.daemon.ok
      ? ['     daemon:      reachable']
      : [
          `  ${c.yellow}⚠${c.reset}  docker daemon not reachable → exec tools will fail for: ${who}`,
          ...(report.daemon.stderr ? [`     ${c.dim}${report.daemon.stderr}${c.reset}`] : []),
        ]
    : [];
  if (report.image) {
    const pull =
      report.imagePulled === 'missing'
        ? [
            `  ${c.yellow}⚠${c.reset}  docker image not pulled → exec tools will fail for: ${who}`,
            `     ${c.dim}docker pull ${report.image}${c.reset}`,
          ]
        : [];
    return [
      `     docker:      ${report.image} ${c.dim}(${who})${c.reset}`,
      ...daemon,
      ...pull,
      ...routing,
    ];
  }
  return [
    `  ${c.yellow}⚠${c.reset}  docker posture, no image configured → exec tools will fail for: ${who}`,
    `     ${c.dim}${report.missingMessage ?? ''}${c.reset}`,
    ...daemon,
    ...routing,
  ];
}
