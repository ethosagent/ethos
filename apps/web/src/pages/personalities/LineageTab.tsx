// The Lineage tab (plan 05 Task F3, D20). Results only: a tree with status and score chips, a detail
// panel (op, diff against the parent, cost, why it was admitted), Send and Restore, and a metrics strip.
// The opt-in switch is on the Learning tab, not here.
//
// Send and Restore only SUBMIT to the Learning inbox (`evolution.send`, `evolution.restore`); the web
// never writes a live personality file. Restore is two steps server-side (submit, then approve with an
// override reason), so the inbox audit shows both.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, Input, Spin, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { getClientId } from '../../lib/clientId';
import {
  canSend,
  metricsStrip,
  nodeBadge,
  refusalMessage,
  restorableIds,
  scoreChips,
} from '../../lib/evolution';
import { rpc } from '../../rpc';
import { DiffView } from '../learning/DiffView';
import { LineageTree } from './LineageTree';

const keys = {
  status: (id: string) => ['evolution', 'status', id] as const,
  tree: (id: string) => ['evolution', 'tree', id] as const,
  metrics: (id: string) => ['evolution', 'metrics', id] as const,
  variant: (id: string) => ['evolution', 'variant', id] as const,
  diff: (id: string) => ['evolution', 'diff', id] as const,
};

export function LineageTab({ id }: { id: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const status = useQuery({
    queryKey: keys.status(id),
    queryFn: () => rpc.evolution.status({ personalityId: id }),
    retry: false,
  });
  const enabled = status.data?.enabled === true;
  const tree = useQuery({
    queryKey: keys.tree(id),
    queryFn: () => rpc.evolution.tree({ personalityId: id }),
    enabled,
    retry: false,
  });
  const metrics = useQuery({
    queryKey: keys.metrics(id),
    queryFn: () => rpc.evolution.metrics({ personalityId: id }),
    enabled,
    retry: false,
  });

  const treeNodes = tree.data?.nodes;
  const restorable = useMemo(() => restorableIds(treeNodes ?? []), [treeNodes]);

  if (status.isLoading) return <Centered />;
  if (status.error)
    return <Typography.Text type="secondary">{refusalMessage(status.error)}</Typography.Text>;
  if (!enabled) {
    return (
      <Typography.Paragraph type="secondary">
        Harness evolution is not on for this personality. Turn it on from this personality's
        Learning tab; the search itself runs from the CLI with{' '}
        <Typography.Text code>ethos harness run {id}</Typography.Text>.
      </Typography.Paragraph>
    );
  }
  if (tree.isLoading) return <Centered />;
  if (tree.error)
    return <Typography.Text type="secondary">{refusalMessage(tree.error)}</Typography.Text>;
  const nodes = treeNodes ?? [];
  if (nodes.length === 0) {
    return (
      <Typography.Paragraph type="secondary">
        No lineage yet. Run <Typography.Text code>ethos harness init {id}</Typography.Text>, then{' '}
        <Typography.Text code>ethos harness run {id} --tasks … --expected …</Typography.Text>.
      </Typography.Paragraph>
    );
  }
  const node = nodes.find((n) => n.id === selected) ?? null;

  return (
    <div className="lineage">
      {metrics.data ? (
        <dl className="lineage-strip" data-testid="lineage-metrics">
          {metricsStrip(metrics.data).map((m) => (
            <div key={m.label}>
              <dt>{m.label}</dt>
              <dd>
                {m.value}
                <small>{m.note}</small>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="lineage-body">
        <div className="lineage-tree-wrap">
          <LineageTree nodes={nodes} selectedId={selected} onSelect={setSelected} />
        </div>
        {node ? (
          <NodePanel
            personalityId={id}
            nodeId={node.id}
            canSendNow={canSend(node)}
            canRestoreNow={restorable.has(node.id)}
            parentId={node.parentId}
            live={node.live}
          />
        ) : (
          <p className="lineage-note">Select a variant to see what changed and what it cost.</p>
        )}
      </div>
    </div>
  );
}

function Centered() {
  return (
    <div style={{ display: 'grid', placeItems: 'center', height: 160 }}>
      <Spin />
    </div>
  );
}

export function NodePanel({
  personalityId,
  nodeId,
  canSendNow,
  canRestoreNow,
  parentId,
  live,
}: {
  personalityId: string;
  nodeId: string;
  canSendNow: boolean;
  canRestoreNow: boolean;
  parentId: string | null;
  /** The variant the live personality equals (`evolution.tree`'s `live`). */
  live: boolean;
}) {
  const qc = useQueryClient();
  const { notification } = AntApp.useApp();
  const [reason, setReason] = useState('');
  const detail = useQuery({
    queryKey: keys.variant(nodeId),
    queryFn: () => rpc.evolution.variant({ variantId: nodeId }),
    retry: false,
  });
  const diff = useQuery({
    queryKey: keys.diff(nodeId),
    queryFn: () => rpc.evolution.diff({ a: nodeId }),
    enabled: parentId !== null,
    retry: false,
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['evolution'] });
    qc.invalidateQueries({ queryKey: ['learning'] });
  };
  const fail = (title: string) => (err: unknown) =>
    notification.error({ message: title, description: refusalMessage(err) });
  const send = useMutation({
    mutationFn: () => rpc.evolution.send({ variantId: nodeId }),
    onSuccess: () => {
      notification.success({ message: 'Sent to the Learning inbox', placement: 'topRight' });
      refresh();
    },
    onError: fail('Send refused'),
  });
  const restore = useMutation({
    mutationFn: () =>
      rpc.evolution.restore({ variantId: nodeId, reason: reason.trim(), clientId: getClientId() }),
    onSuccess: (r) => {
      notification.success({
        message: r.approved ? 'Restored' : 'Submitted to the Learning inbox',
        description: r.approved ? undefined : 'It still needs your approval there.',
        placement: 'topRight',
      });
      setReason('');
      refresh();
    },
    onError: fail('Restore refused'),
  });

  if (detail.isLoading) return <Centered />;
  if (detail.error || !detail.data) {
    return <p className="lineage-note">{refusalMessage(detail.error)}</p>;
  }
  const d = detail.data;
  const row = d.row;
  const badge = nodeBadge({
    status: row.status,
    promotionState: row.promotionState,
    live,
    reason: row.statusReason,
  });
  const chips = scoreChips({
    alphaTrain: d.latestTrain?.meanScore ?? null,
    alphaHeldout: d.latestHeldout?.meanScore ?? null,
  });

  return (
    <div className="lineage-panel" data-testid="lineage-panel" data-personality={personalityId}>
      <h4>
        <span className="learning-mono">{row.id.slice(0, 10)}</span> {badge.icon} {badge.word}
      </h4>
      <dl className="lineage-kv">
        <dt>Op</dt>
        <dd>{row.op ? row.op.kind : 'none (root)'}</dd>
        {row.op ? (
          <>
            <dt>Why</dt>
            <dd>{row.op.rationale}</dd>
          </>
        ) : null}
        <dt>Scores</dt>
        <dd>
          {chips.train} · {chips.heldout}
        </dd>
        <dt>Cost</dt>
        <dd>${d.costUsd.toFixed(3)}</dd>
        <dt>Kept because</dt>
        <dd>{d.admittedFor ?? row.statusReason ?? '—'}</dd>
        <dt>Files</dt>
        <dd>{row.files.join(', ')}</dd>
      </dl>
      {diff.data?.files.map((f) => (
        <div key={f.rel}>
          <div className="lineage-note learning-mono">{f.rel}</div>
          <DiffView before={f.before} after={f.after ?? ''} core={null} />
        </div>
      ))}
      {diff.error ? <p className="lineage-note">{refusalMessage(diff.error)}</p> : null}
      <div className="lineage-actions">
        <Button
          size="small"
          disabled={!canSendNow}
          loading={send.isPending}
          onClick={() => send.mutate()}
        >
          Send to inbox
        </Button>
      </div>
      {canRestoreNow ? (
        <div className="lineage-actions">
          <Input
            size="small"
            style={{ width: 180 }}
            aria-label="Reason for restoring"
            placeholder="Reason for restoring"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Button
            size="small"
            disabled={reason.trim() === ''}
            loading={restore.isPending}
            onClick={() => restore.mutate()}
          >
            Restore
          </Button>
        </div>
      ) : null}
      <p className="lineage-note">
        Send needs a recorded held-out win. Restore submits this version and approves it with your
        reason; both show in the Learning audit.
      </p>
    </div>
  );
}
