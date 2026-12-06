import {
  EvalPublicSuiteIdSchema,
  type EvalSuiteImportInput,
  type EvalSuiteImportState,
  type EvalSuiteSummary,
} from '@ethosagent/web-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { rpc } from '../../rpc';
import { rpcErrorText } from './RunSuite';

// Lab → Eval → Suites: `ethos eval import <suite>` from the web (plan 02b S6). The import runs in
// the web-api process (EvalSuiteService.importPublic), one at a time; this module asks for it and
// polls `evalSuite.importState`. The button shows only on a not-imported public row; a done import
// refreshes the suite list, so the row then reads as imported.

const POLL_MS = 2_000;
const IMPORT_STATE_KEY = ['evalSuite', 'importState'] as const;

/** An integer of 1 or more, or null (empty or anything else = every instance). */
export function parseLimit(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && Number.isSafeInteger(n) ? n : null;
}

export function importInput(
  suiteId: EvalSuiteImportInput['suiteId'],
  limit: number | null,
): EvalSuiteImportInput {
  return limit === null ? { suiteId } : { suiteId, limit };
}

/** The status line for the import state, or null while idle. */
export function importStatusText(state: EvalSuiteImportState): string | null {
  switch (state.state) {
    case 'idle':
      return null;
    case 'running':
      return `Importing ${state.suiteId ?? 'public suite'}…`;
    case 'done':
      return `Imported ${state.imported ?? 0} of ${state.rows ?? 0} rows.`;
    case 'failed':
      return `Import failed: ${state.error ?? 'unknown error'}`;
  }
}

/** The id as the contract narrows it, or null for a suite `evalSuite.importPublic` does not know. */
function publicSuiteId(id: string): EvalSuiteImportInput['suiteId'] | null {
  const parsed = EvalPublicSuiteIdSchema.safeParse(id);
  return parsed.success ? parsed.data : null;
}

export function ImportPublicSuite({ suite }: { suite: EvalSuiteSummary }) {
  const qc = useQueryClient();
  const [limitText, setLimitText] = useState('');
  const stateQuery = useQuery({
    queryKey: IMPORT_STATE_KEY,
    queryFn: () => rpc.evalSuite.importState(),
    enabled: suite.source === 'public',
    refetchInterval: (q) => (q.state.data?.state.state === 'running' ? POLL_MS : false),
  });
  const startMut = useMutation({
    mutationFn: (input: EvalSuiteImportInput) => rpc.evalSuite.importPublic(input),
    onSuccess: (out) => qc.setQueryData(IMPORT_STATE_KEY, out),
  });
  const state = stateQuery.data?.state ?? { state: 'idle' as const };

  // A finished import: the list (and its imported flag) and the tasks read the new cache.
  // Only on the transition to done: a remount holding a stale `done` state must not refetch.
  const previous = useRef(state.state);
  useEffect(() => {
    const was = previous.current;
    previous.current = state.state;
    if (state.state === 'done' && was !== 'done') {
      void qc.invalidateQueries({ queryKey: ['evalSuite'] });
    }
  }, [state.state, qc]);

  const suiteId = publicSuiteId(suite.suiteId);
  if (suite.source !== 'public' || suiteId === null || suite.public === undefined) return null;
  const imported = suite.public.imported;
  const running = state.state === 'running';
  const status = state.suiteId === suite.suiteId ? importStatusText(state) : null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only stops the suite row's select-on-click and Enter/Space from firing on these controls
    <div
      className="eval-suite-import"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {imported ? (
        <div className="eval-suite-dim">
          public · {suite.public.instances} instances · revision{' '}
          <span className="eval-suite-mono">{suite.public.revision.slice(0, 12)}</span>
        </div>
      ) : (
        <div className="eval-suite-import-controls">
          <Input
            aria-label="Import limit"
            size="small"
            inputMode="numeric"
            placeholder="every instance"
            value={limitText}
            disabled={running}
            onChange={(e) => setLimitText(e.target.value)}
            style={{ width: 140 }}
          />
          <Button
            size="small"
            type="primary"
            loading={running || startMut.isPending}
            onClick={() => startMut.mutate(importInput(suiteId, parseLimit(limitText)))}
          >
            Import
          </Button>
        </div>
      )}
      {status !== null ? (
        <Typography.Text type={state.state === 'failed' ? 'danger' : 'secondary'}>
          {status}
        </Typography.Text>
      ) : null}
      {startMut.error ? (
        <Typography.Text type="danger">{rpcErrorText(startMut.error)}</Typography.Text>
      ) : null}
    </div>
  );
}
