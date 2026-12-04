import type { SandboxesOutputs } from '@ethosagent/web-contracts';
import type { CSSProperties } from 'react';
import { formatRateUsd as usd } from '../../../lib/usage-format';

export type SandboxHealthData = SandboxesOutputs['health'];
type ProviderHealth = SandboxHealthData['providers'][number];

const MONO: CSSProperties = {
  fontFamily: "'Geist Mono', monospace",
  fontVariantNumeric: 'tabular-nums',
};
const LINE: CSSProperties = { fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.7 };

function availability(p: ProviderHealth): { text: string; color: string } {
  if (!p.registered) return { text: '✗ not registered', color: 'var(--error)' };
  if (p.available === true) return { text: '✓ available', color: 'var(--success)' };
  return { text: '⚠ unavailable', color: 'var(--warning)' };
}

function metricsLine(m: NonNullable<ProviderHealth['metrics']>): string {
  const ms = (n: number | null) => (n === null ? '-' : `${Math.round(n)}`);
  return `restores ${m.restores} (p50 ${ms(m.restoreP50Ms)} / p95 ${ms(m.restoreP95Ms)} ms), pauseRefusals ${m.pauseRefusals}, downgrades ${m.downgrades}, seedSnapshots ${m.seedSnapshots}`;
}

/** Wave 3 lines, in the words `ethos doctor` prints (`wave3Lines`): trust, probe, findings, rate. */
export function wave3Lines(p: ProviderHealth): string[] {
  const out: string[] = [];
  if (p.source === 'plugin') out.push(p.trusted ? 'plugin · trusted' : 'plugin · NOT trusted');
  const probe = p.probe;
  if (probe === 'pending') out.push('probe: pending (runs at the next start)');
  else if (probe) {
    out.push(`probe: ${probe.status} (v${probe.version}, ${new Date(probe.ranAt).toISOString()})`);
    for (const f of probe.findings) {
      out.push(
        `${f.capability}: effective ${String(f.effective)} (declared ${String(f.declared)}) — ${f.reason}`,
      );
    }
    if (probe.failure) out.push(`probe failed at ${probe.failure.step}: ${probe.failure.error}`);
  }
  const pricing = p.pricing;
  if (pricing?.basis === 'plugin-declared') {
    const r = pricing.rate;
    out.push(
      `pricing: plugin-declared ${usd(r.vcpuSecondUsd)}/vCPU-s, ${usd(r.gibSecondUsd)}/GiB-s (${r.source}, ${r.asOf})`,
    );
  } else if (pricing?.basis === 'unknown') {
    out.push('pricing: unknown (no rate declared; spend counts as $0)');
  }
  return out;
}

/** One compact strip: providers, workspace counts, orphans, lost goals, dev-provider warning. */
export function SandboxHealth({ health }: { health: SandboxHealthData }) {
  if (!health.live) {
    return <div style={LINE}>No sandbox runtime in this process.</div>;
  }
  const states = Object.entries(health.rowsByState)
    .map(([s, n]) => `${s} ${n}`)
    .join(', ');
  return (
    <div
      style={{
        borderTop: '1px solid var(--border-subtle)',
        borderBottom: '1px solid var(--border-subtle)',
        padding: '6px 0',
      }}
    >
      {health.providers.map((p) => {
        const a = availability(p);
        return (
          <div key={p.name} style={LINE}>
            <span style={{ ...MONO, color: 'var(--text-primary)' }}>{p.name}</span>{' '}
            <span style={{ color: a.color }}>{a.text}</span> · credentials: {p.credentials} ·
            region: <span style={MONO}>{p.region}</span>
            {(p.notes ?? []).map((n) => (
              <div key={n} style={{ fontSize: 11, color: 'var(--warning)' }}>
                ⚠ {n}
              </div>
            ))}
            {wave3Lines(p).map((l) => (
              <div key={l} style={{ ...MONO, fontSize: 11, color: 'var(--text-tertiary)' }}>
                {l}
              </div>
            ))}
            {p.metrics ? (
              <div style={{ ...MONO, fontSize: 11, color: 'var(--text-tertiary)' }}>
                {metricsLine(p.metrics)}
              </div>
            ) : null}
          </div>
        );
      })}
      <div style={LINE}>
        workspaces: {states || 'none'} ·{' '}
        {health.orphans === null ? 'no ledger yet' : `orphans: ${health.orphans} (dry run)`}
        {health.lostGoals > 0 ? (
          <span style={{ color: 'var(--warning)' }}> · ⚠ lost goals: {health.lostGoals}</span>
        ) : (
          <span> · lost goals: 0</span>
        )}
      </div>
      {health.devProviderActive ? (
        <div style={{ ...LINE, color: 'var(--warning)' }}>
          ⚠ dev provider active (ETHOS_SANDBOX_FAKE=1): fake is not a sandbox
        </div>
      ) : null}
    </div>
  );
}
