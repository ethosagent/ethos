import { workloadKindOf } from '@ethosagent/types';
import type { SandboxListEntry } from '@ethosagent/web-contracts';
import { Button, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { CSSProperties } from 'react';

export type HibernateCapability = 'none' | 'filesystem' | 'memory';

export interface SandboxTableProps {
  workspaces: readonly SandboxListEntry[];
  /** Per-provider hibernate capability, shown as a small badge in the Provider cell. */
  hibernateBadges?: Record<string, HibernateCapability>;
  /** Per-provider warnings (`providerNotes`), shown after the hibernate badge. */
  providerNotes?: Record<string, readonly string[]>;
  onOpen: (key: string) => void;
}

const MONO: CSSProperties = {
  fontFamily: "'Geist Mono', monospace",
  fontVariantNumeric: 'tabular-nums',
};

/** Status text and its semantic colour; colour is never the only signal. */
export function stateDisplay(state: string): { text: string; color: string } {
  switch (state) {
    case 'running':
      return { text: '⏳ running', color: 'var(--info)' };
    case 'hibernated':
      return { text: 'hibernated', color: 'var(--text-secondary)' };
    case 'lost':
    case 'error':
      return { text: `✗ ${state}`, color: 'var(--error)' };
    case 'destroyed':
      return { text: 'destroyed', color: 'var(--text-tertiary)' };
    default:
      return { text: state, color: 'var(--text-secondary)' };
  }
}

/**
 * What a provider's catalog entry says the operator should know at a glance: egress that is not
 * enforced (declared `egress: 'none'`, so every plan is `honoured: false`) and an adapter never
 * run against its real vendor.
 */
export function providerNotes(p: {
  capabilities: { egress: string };
  liveVerified: boolean;
}): string[] {
  return [
    ...(p.capabilities.egress === 'none' ? ['egress: not enforced'] : []),
    ...(p.liveVerified ? [] : ['not live-verified']),
  ];
}

/** The number exactly as `ethos sandbox ls` prints it (the service already rounded it). */
const num = (n: number | null): string => (n === null ? '-' : String(n));

export function SandboxTable({
  workspaces,
  hibernateBadges,
  providerNotes: notes,
  onOpen,
}: SandboxTableProps) {
  if (workspaces.length === 0) {
    return (
      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', padding: '12px 0' }}>
        No sandbox workspaces.
      </div>
    );
  }
  const mono = (text: string) => <span style={MONO}>{text}</span>;
  const columns: ColumnsType<SandboxListEntry> = [
    {
      title: 'Key',
      dataIndex: 'key',
      render: (key: string) => (
        <Button
          type="link"
          size="small"
          style={{ ...MONO, padding: 0 }}
          onClick={() => onOpen(key)}
        >
          {key}
        </Button>
      ),
    },
    { title: 'Kind', key: 'kind', render: (_: unknown, w) => workloadKindOf(w.key) ?? '-' },
    {
      title: 'Provider',
      dataIndex: 'provider',
      render: (provider: string) => {
        const badge = hibernateBadges?.[provider];
        return (
          <>
            {provider}
            {badge ? (
              <span style={{ marginLeft: 6, fontSize: 10, color: 'var(--text-tertiary)' }}>
                hibernate: {badge}
              </span>
            ) : null}
            {(notes?.[provider] ?? []).map((n) => (
              <span key={n} style={{ marginLeft: 6, fontSize: 10, color: 'var(--warning)' }}>
                {n}
              </span>
            ))}
          </>
        );
      },
    },
    {
      title: 'State',
      dataIndex: 'state',
      render: (state: string) => {
        const st = stateDisplay(state);
        return <span style={{ color: st.color }}>{st.text}</span>;
      },
    },
    { title: 'Region', dataIndex: 'region', render: (r: string | null) => mono(r ?? '-') },
    {
      title: 'Active min',
      dataIndex: 'activeMinutes',
      align: 'right',
      render: (n: number | null) => mono(num(n)),
    },
    {
      title: 'Wall min',
      dataIndex: 'wallMinutes',
      align: 'right',
      render: (n: number | null) => mono(num(n)),
    },
    {
      title: 'Cost $',
      dataIndex: 'costUsd',
      align: 'right',
      render: (usd: number | null) => mono(usd === null ? '-' : usd.toFixed(4)),
    },
  ];
  return (
    <Table<SandboxListEntry>
      size="small"
      rowKey="key"
      pagination={false}
      columns={columns}
      dataSource={[...workspaces]}
    />
  );
}
