import { workloadKindOf } from '@ethosagent/types';
import { useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, Spin } from 'antd';
import { useCallback, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { GoalAskPanel } from '../features/goals/components/GoalAskPanel';
import { sandboxesKeys } from '../features/sandboxes/api/keys';
import {
  useSandboxDestroy,
  useSandboxHibernate,
  useSandboxReapDryRun,
} from '../features/sandboxes/api/mutations';
import { useSandbox, useSandboxesList, useSandboxHealth } from '../features/sandboxes/api/queries';
import { ActivityPanel } from '../features/sandboxes/components/ActivityPanel';
import { DestroyDialog } from '../features/sandboxes/components/DestroyDialog';
import { FileBrowser } from '../features/sandboxes/components/FileBrowser';
import { SandboxHealth } from '../features/sandboxes/components/SandboxHealth';
import { providerNotes, SandboxTable } from '../features/sandboxes/components/SandboxTable';
import { useSandboxProviders } from '../features/settings/api/execution';

const MONO = { fontFamily: "'Geist Mono', monospace", fontVariantNumeric: 'tabular-nums' } as const;
const SECTION = {
  fontSize: 10,
  fontWeight: 500,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: 'var(--text-tertiary)',
  margin: '24px 0 8px',
} as const;

const iso = (ms: number | null): string => (ms === null ? '-' : new Date(ms).toISOString());
const dash = (v: string | number | null): string => (v === null ? '-' : String(v));

export function Sandboxes() {
  const navigate = useNavigate();
  const list = useSandboxesList();
  const health = useSandboxHealth();
  const reap = useSandboxReapDryRun();
  // The capability badge per provider (`hibernate`: memory / filesystem / none), from the catalog.
  const catalog = useSandboxProviders();
  const hibernateBadges = Object.fromEntries(
    (catalog.data ?? []).map((p) => [p.name, p.capabilities.hibernate]),
  );
  // Unenforced egress and never-live-verified adapters, from the same catalog.
  const notes = Object.fromEntries((catalog.data ?? []).map((p) => [p.name, providerNotes(p)]));
  return (
    <div style={{ padding: '24px 32px', maxWidth: 1100 }}>
      <h1 style={{ fontSize: 16, fontWeight: 500, margin: '0 0 12px' }}>Sandboxes</h1>
      {health.data ? <SandboxHealth health={health.data} /> : null}
      <div style={{ margin: '12px 0', display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <Button size="small" loading={reap.isPending} onClick={() => reap.mutate()}>
          Dry-run reap
        </Button>
        {reap.data ? (
          <div style={{ ...MONO, fontSize: 12, color: 'var(--text-secondary)' }}>
            {reap.data.providers.map((p) => (
              <div key={p.provider}>
                {`${p.provider}: would destroy ${p.destroyOrphans.length} orphan(s), mark ${p.markLost.length} lost, hibernate ${p.hibernateStale.length} stale, destroy ${p.destroyRetained.length} past retention`}
              </div>
            ))}
          </div>
        ) : null}
      </div>
      {list.isLoading ? (
        <Spin />
      ) : list.data && !list.data.live ? (
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
          No sandbox runtime in this process.
        </div>
      ) : (
        <SandboxTable
          workspaces={list.data?.workspaces ?? []}
          hibernateBadges={hibernateBadges}
          providerNotes={notes}
          onOpen={(key) => navigate(`/sandboxes/${encodeURIComponent(key)}`)}
        />
      )}
    </div>
  );
}

export function SandboxDetail() {
  const params = useParams<{ key: string }>();
  const key = decodeURIComponent(params.key ?? '');
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const detail = useSandbox(key);
  const queryClient = useQueryClient();
  // The detail query is not polled: a lifecycle event on the feed means the row changed.
  const refreshDetail = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: sandboxesKeys.detail(key) });
    void queryClient.invalidateQueries({ queryKey: sandboxesKeys.list() });
  }, [queryClient, key]);
  const hibernate = useSandboxHibernate();
  const destroy = useSandboxDestroy();
  const [destroyOpen, setDestroyOpen] = useState(false);

  const result = detail.data;
  const ws = result?.ok ? result.workspace : null;
  const root = result?.ok ? result.root : null;
  const isGoal = workloadKindOf(key) === 'goals';
  const goalRunning = isGoal && ws?.state === 'running';

  // Every field `ethos sandbox show --json` prints (sandbox-ui-parity.test.ts checks the labels).
  const fields: Array<[string, string]> = ws
    ? [
        ['state', ws.state],
        ['kind', dash(ws.workloadKind)],
        ['provider', ws.provider],
        ['sandbox id', dash(ws.providerSandboxId)],
        ['region', dash(ws.region)],
        ['template', ws.template],
        ['cpu', String(ws.cpu)],
        ['memory MB', String(ws.memoryMb)],
        ['active min', dash(ws.activeMinutes)],
        ['wall min', String(ws.wallMinutes)],
        ['cost $', ws.costUsd === null ? '-' : ws.costUsd.toFixed(4)],
        ['created', iso(ws.createdAt)],
        ['last exec', iso(ws.lastExecAt)],
        ['retain until', iso(ws.retainUntil)],
        ['pinned', ws.pinned ? 'yes' : 'no'],
        [
          'snapshot',
          ws.snapshotRef === null ? '-' : `${ws.snapshotRef} (${dash(ws.snapshotMode)})`,
        ],
        ['snapshot expires', iso(ws.snapshotExpiresAt)],
        ['holder', dash(ws.holder)],
        ['holder heartbeat', iso(ws.holderHeartbeatAt)],
        ['secret epoch', String(ws.secretEpoch)],
        ['credential proxy', dash(ws.credentialProxy)],
        [
          'last activity',
          ws.lastActivityKind ? `${ws.lastActivityKind} ${iso(ws.lastActivityAt)}` : '-',
        ],
      ]
    : [];

  return (
    <div style={{ padding: '24px 32px', maxWidth: 1100 }}>
      <Link to="/sandboxes" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
        Sandboxes
      </Link>
      <h1 style={{ ...MONO, fontSize: 16, fontWeight: 500, margin: '4px 0 12px' }}>{key}</h1>
      {detail.isLoading ? <Spin /> : null}
      {result && !result.ok ? (
        <div style={{ fontSize: 12, color: 'var(--error)' }}>{result.message}</div>
      ) : null}
      {ws ? (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
              gap: '6px 24px',
            }}
          >
            {fields.map(([label, value]) => (
              <div key={label} style={{ fontSize: 12 }}>
                <span style={{ color: 'var(--text-tertiary)' }}>{label} </span>
                <span style={{ ...MONO, color: 'var(--text-primary)' }}>{value}</span>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8, margin: '16px 0' }}>
            <Button
              size="small"
              disabled={ws.state !== 'running'}
              loading={hibernate.isPending}
              onClick={() =>
                hibernate.mutate(key, {
                  onSuccess: (r) => {
                    if (!r.ok) message.error(r.message);
                  },
                })
              }
            >
              Hibernate
            </Button>
            <Button size="small" danger onClick={() => setDestroyOpen(true)}>
              Destroy
            </Button>
          </div>
          <DestroyDialog
            open={destroyOpen}
            sandboxKey={key}
            goalRunning={goalRunning}
            onCancel={() => setDestroyOpen(false)}
            onConfirm={(force) => {
              setDestroyOpen(false);
              destroy.mutate(
                { key, force },
                {
                  onSuccess: (r) => {
                    if (r.ok) navigate('/sandboxes');
                    else message.error(r.message);
                  },
                },
              );
            }}
          />
          {isGoal ? (
            <>
              <div style={SECTION}>Ask goal</div>
              <GoalAskPanel goalId={key.slice(key.indexOf(':') + 1)} />
            </>
          ) : null}
          <div style={SECTION}>Activity</div>
          <ActivityPanel sandboxKey={key} onLifecycle={refreshDetail} />
          <div style={SECTION}>Files</div>
          {root === null ? null : <FileBrowser sandboxKey={key} root={root} />}
        </>
      ) : null}
    </div>
  );
}
