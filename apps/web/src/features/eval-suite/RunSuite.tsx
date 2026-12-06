import { StopOutlined } from '@ant-design/icons';
import type {
  EvalSuiteProgress,
  EvalSuiteRunState,
  EvalSuiteStartInput,
} from '@ethosagent/web-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, InputNumber, Modal, Progress, Radio, Select, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { rpc } from '../../rpc';
import { gradingText, pct, usd } from './format';

// Lab → Eval → Suites: start, watch and cancel a suite run (plan 02 G1, T9b,
// U25), the web's `ethos eval suite run`. The run executes in the web-api
// process (EvalSuiteService), so it survives closing this tab; this module
// only asks for it and polls it.
//   • RunSuiteButton — the `.eval-suite-actions` control. Disabled, with the
//     server's reason, while a web run is active or Docker is down.
//   • RunSuiteDialog — the confirm step (D-b): the CLI defaults from
//     `evalSuite.runState`, editable, and "This run can spend up to $X".
//   • RunPanel — attempts and spend while running, with Cancel; then the
//     result: status, per-suite pass@1 and the U14 verdict per suite.

/** How often a running run is polled (D-d). */
const POLL_MS = 3_000;

const RUN_STATE_KEY = ['evalSuite', 'runState'] as const;

/** `code`/`message` and the `data.action` `routes/rpc.ts` gives an EthosError. */
const RpcErrorSchema = z.object({ message: z.string(), data: z.object({ action: z.string() }) });

export function rpcErrorText(err: unknown): string {
  const parsed = RpcErrorSchema.safeParse(err);
  if (parsed.success) return `${parsed.data.message} ${parsed.data.data.action}`;
  return err instanceof Error ? err.message : String(err);
}

/** The runner's state for the start control; shared by the button and the panel. */
export function useRunState() {
  return useQuery({ queryKey: RUN_STATE_KEY, queryFn: () => rpc.evalSuite.runState() });
}

/** Why the button is disabled, or null. */
export function startBlockedReason(state: EvalSuiteRunState | undefined): string | null {
  if (state === undefined) return 'Loading the run settings…';
  if (state.active !== null) {
    return `An eval run is already in progress (run ${state.active.runId}).`;
  }
  if (!state.docker.available) {
    return [state.docker.cause, state.docker.action].filter((t) => t !== null).join('. ');
  }
  return null;
}

export function RunSuiteButton({
  suiteId,
  onStarted,
}: {
  suiteId: string;
  onStarted: (runId: string) => void;
}) {
  const stateQuery = useRunState();
  const [open, setOpen] = useState(false);
  const blocked = stateQuery.error
    ? `Run settings did not load: ${rpcErrorText(stateQuery.error)}`
    : startBlockedReason(stateQuery.data);
  return (
    <div className="eval-suite-run-control">
      {blocked !== null ? <span className="eval-suite-dim">{blocked}</span> : null}
      <Button type="primary" disabled={blocked !== null} onClick={() => setOpen(true)}>
        Run suite
      </Button>
      {open && stateQuery.data ? (
        <RunSuiteDialog
          suiteId={suiteId}
          defaults={stateQuery.data.defaults}
          onClose={() => setOpen(false)}
          onStarted={(runId) => {
            setOpen(false);
            onStarted(runId);
          }}
        />
      ) : null}
    </div>
  );
}

type Defaults = EvalSuiteRunState['defaults'];

function RunSuiteDialog({
  suiteId,
  defaults,
  onClose,
  onStarted,
}: {
  suiteId: string;
  defaults: Defaults;
  onClose: () => void;
  onStarted: (runId: string) => void;
}) {
  const qc = useQueryClient();
  const [scope, setScope] = useState<'suite' | 'all'>('suite');
  const [split, setSplit] = useState<EvalSuiteStartInput['split']>(defaults.split);
  const [attempts, setAttempts] = useState(defaults.attempts);
  const [sample, setSample] = useState<number | null>(null);
  const [budgetUsd, setBudgetUsd] = useState(defaults.budgetUsd);
  const [concurrency, setConcurrency] = useState(defaults.concurrency);

  const input: EvalSuiteStartInput = {
    suites: scope === 'all' ? 'all' : [suiteId],
    split,
    ...(sample !== null ? { sample } : {}),
    attempts,
    budgetUsd,
    concurrency,
  };
  const startMut = useMutation({
    mutationFn: () => rpc.evalSuite.start(input),
    onSuccess: ({ runId }) => {
      void qc.invalidateQueries({ queryKey: RUN_STATE_KEY });
      onStarted(runId);
    },
  });

  return (
    <Modal
      open
      title="Run eval suite"
      onCancel={onClose}
      onOk={() => startMut.mutate()}
      okText="Start run"
      cancelText="Cancel"
      okButtonProps={{ loading: startMut.isPending }}
      destroyOnHidden
    >
      <div className="eval-suite-run-form">
        <span className="eval-suite-label">Suites</span>
        <Radio.Group
          value={scope}
          onChange={(e) => setScope(e.target.value === 'all' ? 'all' : 'suite')}
          options={[
            { value: 'suite', label: <span className="eval-suite-mono">{suiteId}</span> },
            {
              value: 'all',
              label: (
                <span>
                  All configured:{' '}
                  <span className="eval-suite-mono">{defaults.suites.join(', ') || 'none'}</span>
                </span>
              ),
            },
          ]}
        />
        <span className="eval-suite-label">Split</span>
        <Select
          aria-label="Split"
          value={split}
          onChange={setSplit}
          options={[
            { value: 'all', label: 'all (train and held-out)' },
            { value: 'train', label: 'train' },
            { value: 'heldout', label: 'held-out (scores only)' },
          ]}
        />
        <span className="eval-suite-label">Attempts</span>
        <InputNumber
          aria-label="Attempts"
          min={1}
          precision={0}
          value={attempts}
          onChange={(v) => setAttempts(v ?? defaults.attempts)}
        />
        <span className="eval-suite-label">Sample</span>
        <InputNumber
          aria-label="Sample"
          min={1}
          precision={0}
          value={sample}
          placeholder="every task"
          onChange={(v) => setSample(v ?? null)}
        />
        <span className="eval-suite-label">Concurrency</span>
        <InputNumber
          aria-label="Concurrency"
          min={1}
          max={defaults.maxConcurrency}
          precision={0}
          value={concurrency}
          onChange={(v) => setConcurrency(v ?? defaults.concurrency)}
        />
        <span className="eval-suite-label">Budget (USD)</span>
        <InputNumber
          aria-label="Budget"
          min={0.01}
          step={0.5}
          precision={2}
          value={budgetUsd}
          onChange={(v) => setBudgetUsd(v ?? defaults.budgetUsd)}
        />
      </div>
      <p className="eval-suite-run-budget">This run can spend up to {usd(budgetUsd)}.</p>
      <div className="eval-suite-dim">
        Trigger api: no alert is raised; the result is compared with the weekly baseline.
        {sample !== null ? ` Sample seed ${defaults.sampleSeed}.` : ''} Eval homes are deleted after
        each attempt.
      </div>
      {startMut.error ? (
        <Typography.Text type="danger">{rpcErrorText(startMut.error)}</Typography.Text>
      ) : null}
    </Modal>
  );
}

const STATE_LABEL: Record<EvalSuiteProgress['state'], string> = {
  running: 'Running',
  finished: 'Finished',
  cancelled: 'Cancelled',
  error: 'Stopped with an error',
};

const STATE_TAG: Record<EvalSuiteProgress['state'], string> = {
  running: 'processing',
  finished: 'success',
  cancelled: 'default',
  error: 'error',
};

export function RunPanel({ runId, onDismiss }: { runId: string; onDismiss: () => void }) {
  const qc = useQueryClient();
  const progressQuery = useQuery({
    queryKey: ['evalSuite', 'progress', runId],
    queryFn: () => rpc.evalSuite.progress({ runId }),
    refetchInterval: (q) => (q.state.data?.progress?.state === 'running' ? POLL_MS : false),
  });
  const cancelMut = useMutation({
    mutationFn: () => rpc.evalSuite.cancel({ runId }),
    onSuccess: (out) => qc.setQueryData(['evalSuite', 'progress', runId], out),
  });
  const p = progressQuery.data?.progress ?? null;
  const settled = p !== null && p.state !== 'running';

  // A settled run: the list, the trend and the start control read new rows.
  useEffect(() => {
    if (settled) void qc.invalidateQueries({ queryKey: ['evalSuite'], exact: false });
  }, [settled, qc]);

  if (progressQuery.isLoading) return null;
  if (p === null) {
    return (
      <div className="eval-suite-run">
        <span className="eval-suite-dim">
          Run {runId} is no longer tracked by this server; its recorded result, if any, is in the
          trend.
        </span>
        <Button size="small" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    );
  }
  const planned = Math.max(p.plannedAttempts, 1);
  return (
    <div className="eval-suite-run">
      <div className="eval-suite-run-head">
        <span className="eval-suite-label">Run</span>
        <Tag color={STATE_TAG[p.state]}>{STATE_LABEL[p.state]}</Tag>
        <span className="eval-suite-mono">
          {p.runId} · {p.spec.suites.join(', ')} · split {p.spec.split}
        </span>
        {p.state === 'running' ? (
          <Button
            size="small"
            danger
            icon={<StopOutlined />}
            loading={cancelMut.isPending}
            disabled={p.cancelRequested}
            onClick={() => cancelMut.mutate()}
          >
            {p.cancelRequested ? 'Cancelling…' : 'Cancel run'}
          </Button>
        ) : (
          <Button size="small" onClick={onDismiss}>
            Dismiss
          </Button>
        )}
      </div>
      <Progress
        percent={Math.round((p.completedAttempts / planned) * 100)}
        size="small"
        status={p.state === 'running' ? 'active' : p.state === 'error' ? 'exception' : 'normal'}
        showInfo={false}
      />
      <div className="eval-suite-mono">
        {p.completedAttempts}/{p.plannedAttempts} attempts · {usd(p.spentUsd)} of{' '}
        {usd(p.spec.budgetUsd)}
        {p.state === 'running' && gradingText(p.gradingAttempts) !== null
          ? ` · ${gradingText(p.gradingAttempts)}`
          : ''}
      </div>
      {p.error !== null ? (
        <Typography.Text type="danger">
          {p.error.cause}
          {p.error.action !== null ? ` ${p.error.action}` : ''}
        </Typography.Text>
      ) : null}
      {p.result !== null ? <RunResult result={p.result} /> : null}
    </div>
  );
}

function RunResult({ result }: { result: NonNullable<EvalSuiteProgress['result']> }) {
  const suites = [...new Set((result.run?.perSuite ?? []).map((s) => s.suiteId))];
  return (
    <div className="eval-suite-run-result">
      {result.run !== null ? (
        <span className="eval-suite-mono">status {result.run.status}</span>
      ) : null}
      {suites.map((suiteId) => {
        const own = result.run?.perSuite.filter((s) => s.suiteId === suiteId) ?? [];
        const headline = own.find((s) => s.split === 'all') ?? own[0];
        const preview = result.comparison.find((c) => c.suiteId === suiteId);
        return (
          <div key={suiteId} className="eval-suite-mono">
            {suiteId}: {headline === undefined ? '?' : `pass@1 ${pct(headline.pass1)}`} ·{' '}
            {preview === undefined ? 'invalid, not compared' : preview.verdict}
          </div>
        );
      })}
      {result.invalid ? (
        <div className="eval-suite-dim">
          The run is invalid (cancelled, failed, infra errors over 5% or low coverage); its numbers
          are not trusted.
        </div>
      ) : null}
    </div>
  );
}
