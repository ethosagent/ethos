import type { EvalTaskOutcome, EvalTaskTrainDetail } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import { Drawer, Input, Segmented, Select, Spin, Table, Tag, Typography } from 'antd';
import { useMemo, useState } from 'react';
import { rpc } from '../../rpc';
import {
  countsText,
  distinct,
  filterTasks,
  HIDDEN_TASK_NOTICE,
  HOW_AN_ATTEMPT_RUNS,
  NO_FILTERS,
  OUTCOME_VIEW,
  type TaskFilters,
  type TaskRow,
} from './task-filters';

// Lab → Eval → Suites → Tasks: every task of the selected suite and how it runs. Train tasks open
// in full; a held-out task is listed by identity and recent outcomes only. The server builds that
// redacted shape (`evalSuite.tasks` / `evalSuite.task`, packages/wiring/src/eval-tasks.ts), so this
// file only renders what it is given. The table filters in the browser: a suite is a few hundred
// rows, already loaded.

function OutcomeDots({ row }: { row: TaskRow }) {
  if (row.outcomes.length === 0) return <span className="eval-suite-dim">no runs</span>;
  return (
    <span className="eval-task-dots">
      {row.outcomes.map((o) => {
        const v = OUTCOME_VIEW[o.outcome];
        return (
          <span
            key={o.runId}
            className={`eval-task-dot eval-task-dot-${v.tone}`}
            role="img"
            aria-label={`${v.word} in ${o.runId}`}
            title={`${v.word} in ${o.runId}`}
          >
            {v.glyph}
          </span>
        );
      })}
    </span>
  );
}

export function TasksSection({ suiteId }: { suiteId: string }) {
  const query = useQuery({
    queryKey: ['evalSuite', 'tasks', suiteId],
    queryFn: () => rpc.evalSuite.tasks({ suiteId }),
  });
  const [filters, setFilters] = useState<TaskFilters>(NO_FILTERS);
  const [open, setOpen] = useState<TaskRow | null>(null);
  const rows = query.data?.tasks;
  const shown = useMemo(() => filterTasks(rows ?? [], filters), [rows, filters]);
  const set = (patch: Partial<TaskFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const opts = (values: string[]) => values.map((v) => ({ value: v, label: v }));

  if (query.isLoading) return <Spin size="small" />;
  if (query.error || query.data === undefined) {
    return (
      <Typography.Text type="danger">
        Failed to load the tasks: {query.error?.message ?? 'no answer'}
      </Typography.Text>
    );
  }
  const all = query.data.tasks;
  const graders = distinct(all.flatMap((r) => (r.split === 'train' ? [r.graderKind] : [])));

  return (
    <div className="eval-tasks">
      <header className="eval-tasks-header">
        <span className="eval-suite-label">Tasks</span>
        <span className="eval-suite-mono">{countsText(query.data.counts)}</span>
        {shown.length !== all.length ? (
          <span className="eval-suite-dim">showing {shown.length}</span>
        ) : null}
      </header>
      <div className="eval-tasks-filters">
        <Segmented
          aria-label="Split"
          value={filters.split}
          onChange={(v) => set({ split: v === 'train' || v === 'heldout' ? v : 'all' })}
          options={[
            { value: 'all', label: 'All' },
            { value: 'train', label: 'Train' },
            { value: 'heldout', label: 'Held-out' },
          ]}
        />
        <Select
          allowClear
          aria-label="Category"
          placeholder="Category"
          value={filters.category}
          onChange={(v) => set({ category: v ?? null })}
          options={opts(distinct(all.map((r) => r.category)))}
        />
        <Select
          allowClear
          aria-label="Difficulty"
          placeholder="Difficulty"
          value={filters.difficulty}
          onChange={(v) => set({ difficulty: v ?? null })}
          options={opts(distinct(all.map((r) => r.difficulty)))}
        />
        <Select
          allowClear
          aria-label="Grader kind"
          placeholder="Grader kind"
          value={filters.grader}
          onChange={(v) => set({ grader: v ?? null })}
          options={opts(graders)}
        />
        <Input
          allowClear
          aria-label="Search task ids"
          placeholder="Search id"
          value={filters.search}
          onChange={(e) => set({ search: e.target.value })}
        />
      </div>
      <Table<TaskRow>
        rowKey="taskId"
        dataSource={shown}
        size="small"
        pagination={{ pageSize: 25, hideOnSinglePage: true, showSizeChanger: false }}
        locale={{
          emptyText:
            all.length === 0 ? 'This suite has no tasks yet.' : 'No task matches these filters.',
        }}
        onRow={(r) => ({
          tabIndex: 0,
          onClick: () => setOpen(r),
          onKeyDown: (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            setOpen(r);
          },
        })}
        columns={[
          {
            title: 'Id',
            key: 'id',
            render: (_, r) => <span className="eval-suite-mono">{r.taskId}</span>,
          },
          { title: 'Category', dataIndex: 'category', key: 'category' },
          { title: 'Difficulty', dataIndex: 'difficulty', key: 'difficulty' },
          {
            title: 'Split',
            key: 'split',
            render: (_, r) =>
              r.split === 'train' ? <Tag>train</Tag> : <Tag color="warning">held-out</Tag>,
          },
          {
            title: 'Grader',
            key: 'grader',
            render: (_, r) =>
              r.split === 'train' ? (
                <span className="eval-suite-mono">{r.graderKind}</span>
              ) : (
                <span className="eval-suite-dim">hidden</span>
              ),
          },
          { title: 'Last outcomes', key: 'outcomes', render: (_, r) => <OutcomeDots row={r} /> },
        ]}
      />
      <Drawer
        open={open !== null}
        onClose={() => setOpen(null)}
        title={open?.taskId}
        size={560}
        destroyOnHidden
      >
        {open === null ? null : open.split === 'train' ? (
          <TrainDetail taskId={open.taskId} />
        ) : (
          <HeldoutDetail row={open} />
        )}
      </Drawer>
    </div>
  );
}

function Facts({ items }: { items: Array<[string, string]> }) {
  return (
    <dl className="eval-task-facts">
      {items.map(([k, v]) => (
        <div key={k} className="eval-task-fact">
          <dt className="eval-suite-label">{k}</dt>
          <dd className="eval-suite-mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function OutcomeList({ outcomes }: { outcomes: EvalTaskOutcome[] }) {
  return (
    <div>
      <div className="eval-suite-label">Recent outcomes</div>
      {outcomes.length === 0 ? (
        <div className="eval-suite-dim">No recent run attempted this task.</div>
      ) : (
        <ul className="eval-task-outcomes">
          {outcomes.map((o) => (
            <li key={o.runId} className="eval-suite-mono">
              {OUTCOME_VIEW[o.outcome].glyph} {OUTCOME_VIEW[o.outcome].word} · {o.runId}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function HeldoutDetail({ row }: { row: TaskRow }) {
  return (
    <div className="eval-task-detail">
      <Typography.Paragraph>{HIDDEN_TASK_NOTICE}</Typography.Paragraph>
      <Facts
        items={[
          ['Category', row.category],
          ['Difficulty', row.difficulty],
          ['Split', 'held-out'],
          ['Source', row.sourceKind],
        ]}
      />
      <OutcomeList outcomes={row.outcomes} />
    </div>
  );
}

function TrainDetail({ taskId }: { taskId: string }) {
  const query = useQuery({
    queryKey: ['evalSuite', 'task', taskId],
    queryFn: () => rpc.evalSuite.task({ taskId }),
  });
  if (query.isLoading) return <Spin size="small" />;
  const d = query.data;
  if (query.error || d === undefined) {
    return (
      <Typography.Text type="danger">
        Failed to load the task: {query.error?.message ?? 'no answer'}
      </Typography.Text>
    );
  }
  if (d.split !== 'train') return <HeldoutDetail row={d} />;
  return <TrainBody d={d} />;
}

function TrainBody({ d }: { d: EvalTaskTrainDetail }) {
  return (
    <div className="eval-task-detail">
      <div>
        <div className="eval-suite-label">Prompt</div>
        <pre className="eval-task-prompt">{d.prompt}</pre>
      </div>
      {d.turns.map((t, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: turns are ordered and never reordered
        <div key={i}>
          <div className="eval-suite-label">Follow-up turn {i + 1}</div>
          <pre className="eval-task-prompt">{t}</pre>
        </div>
      ))}
      <Facts
        items={[
          ['Category', d.category],
          ['Difficulty', d.difficulty],
          ['Source', d.sourceKind],
          ['Image', `${d.env.image} @ ${d.env.digest}`],
          ['Network', d.env.network],
          ['Memory', `${d.env.memoryMb} MB`],
          ['CPU', String(d.env.cpu)],
          ['Timeout', `${d.env.timeoutSec} s`],
          ['Budget', `$${d.budget.maxCostUsd} · ${d.budget.maxToolCalls} tool calls`],
          [
            'Grader',
            `${d.grader.kind}${d.grader.timeoutSec === null ? '' : ` · ${d.grader.timeoutSec} s`}`,
          ],
          ['Solution', d.hasSolution ? 'present (not shown)' : 'none'],
        ]}
      />
      <div>
        <div className="eval-suite-label">Fixture files</div>
        {d.fixtureFiles.length === 0 ? (
          <div className="eval-suite-dim">No fixture.</div>
        ) : (
          <ul className="eval-task-files">
            {d.fixtureFiles.map((f) => (
              <li key={f} className="eval-suite-mono">
                {f}
              </li>
            ))}
            {d.fixtureTruncated ? <li className="eval-suite-dim">more files not listed</li> : null}
          </ul>
        )}
      </div>
      <OutcomeList outcomes={d.outcomes} />
      <div className="eval-suite-dim">{HOW_AN_ATTEMPT_RUNS}</div>
    </div>
  );
}
