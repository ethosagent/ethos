import type { SandboxInspectResult } from '@ethosagent/web-contracts';
import { Button } from 'antd';
import { useEffect, useState } from 'react';
import { formatBytes } from '../../../lib/attachments';
import type { rpc } from '../../../rpc';
import { useSandboxInspect } from '../api/mutations';
import { joinPath, type LsEntry, parentPath, parseLs } from '../lib/activity';

type InspectRequest = Parameters<typeof rpc.sandboxes.inspect>[0];

const MONO = { fontFamily: "'Geist Mono', monospace", fontVariantNumeric: 'tabular-nums' } as const;
const LABEL = {
  fontSize: 10,
  fontWeight: 500,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  color: 'var(--text-tertiary)',
} as const;

/**
 * Build a read-only peek request. `wake` is included only when it is exactly `true`: a plain
 * browse never wakes a hibernated workspace; only the "Wake workspace" button passes true.
 */
export function inspectRequest(
  key: string,
  op: InspectRequest['op'],
  opts: { path?: string; git?: 'status' | 'diff' | 'log'; stat?: boolean } = {},
  wake = false,
): InspectRequest {
  const req: InspectRequest = { key, op };
  if (opts.path !== undefined) req.path = opts.path;
  if (opts.git !== undefined) req.git = opts.git;
  if (opts.stat !== undefined) req.stat = opts.stat;
  if (wake === true) req.wake = true;
  return req;
}

/** Directories first, then files, each alphabetical. */
function sortEntries(entries: readonly LsEntry[]): LsEntry[] {
  return [...entries].sort((a, b) => {
    const ad = a.type === 'd' ? 0 : 1;
    const bd = b.type === 'd' ? 0 : 1;
    return ad - bd || a.name.localeCompare(b.name);
  });
}

export function FileList({
  entries,
  onOpenDir,
  onOpenFile,
}: {
  entries: readonly LsEntry[];
  onOpenDir: (name: string) => void;
  onOpenFile: (name: string) => void;
}) {
  if (entries.length === 0) {
    return <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>Empty directory.</div>;
  }
  return (
    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
      <tbody>
        {sortEntries(entries).map((e) => {
          const isDir = e.type === 'd';
          return (
            <tr key={e.name} title={e.raw}>
              <td style={{ padding: '3px 8px', borderBottom: '1px solid var(--border-subtle)' }}>
                <button
                  type="button"
                  onClick={() => (isDir ? onOpenDir(e.name) : onOpenFile(e.name))}
                  style={{
                    ...MONO,
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    fontSize: 12,
                    color: isDir ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontWeight: isDir ? 500 : 400,
                  }}
                >
                  {e.name}
                  {isDir ? '/' : ''}
                </button>
              </td>
              <td
                style={{
                  ...MONO,
                  padding: '3px 8px',
                  borderBottom: '1px solid var(--border-subtle)',
                  fontSize: 11,
                  color: 'var(--text-tertiary)',
                  textAlign: 'right',
                  width: 90,
                }}
              >
                {isDir || e.size === null ? '' : formatBytes(e.size)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function WakePrompt({ text, onWake }: { text: string; onWake: () => void }) {
  return (
    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
      <pre style={{ ...MONO, margin: '0 0 6px', whiteSpace: 'pre-wrap' }}>{text}</pre>
      <Button size="small" onClick={onWake}>
        Wake workspace
      </Button>
    </div>
  );
}

function Outcome({
  result,
  onWake,
  children,
}: {
  result: SandboxInspectResult;
  onWake: () => void;
  children: (text: string, truncated: boolean) => React.ReactNode;
}) {
  switch (result.status) {
    case 'ok':
      return <>{children(result.text, result.truncated)}</>;
    case 'asleep':
      return <WakePrompt text={result.text} onWake={onWake} />;
    case 'refused':
      return <div style={{ fontSize: 12, color: 'var(--error)' }}>{result.reason}</div>;
    case 'not-found':
      return <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>No such workspace.</div>;
    case 'invalid':
      return (
        <div style={{ fontSize: 12, color: 'var(--error)' }}>
          {result.field}: {result.error}
        </div>
      );
  }
}

interface Shot {
  request: InspectRequest;
  result: SandboxInspectResult;
}

/** Read-only peek at a workspace: ls, cat, git status/diff. Never writes; never wakes unasked. */
export function FileBrowser({ sandboxKey, root }: { sandboxKey: string; root: string }) {
  const [path, setPath] = useState(root);
  const [listing, setListing] = useState<Shot | null>(null);
  const [viewer, setViewer] = useState<Shot | null>(null);
  const lsCall = useSandboxInspect();
  const viewCall = useSandboxInspect();

  const runLs = (request: InspectRequest) =>
    lsCall.mutate(request, { onSuccess: (result) => setListing({ request, result }) });
  const runView = (request: InspectRequest) =>
    viewCall.mutate(request, { onSuccess: (result) => setViewer({ request, result }) });

  // biome-ignore lint/correctness/useExhaustiveDependencies: list when the path or workspace changes
  useEffect(() => {
    runLs(inspectRequest(sandboxKey, 'ls', { path }));
  }, [path, sandboxKey]);

  const entries = listing?.result.status === 'ok' ? parseLs(listing.result.text) : [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button
          size="small"
          disabled={path === root}
          onClick={() => setPath(parentPath(path, root))}
        >
          Up
        </Button>
        <Button size="small" onClick={() => runLs(inspectRequest(sandboxKey, 'ls', { path }))}>
          Refresh
        </Button>
        <Button
          size="small"
          onClick={() => runView(inspectRequest(sandboxKey, 'git', { git: 'status' }))}
        >
          git status
        </Button>
        <Button
          size="small"
          onClick={() => runView(inspectRequest(sandboxKey, 'git', { git: 'diff', stat: true }))}
        >
          git diff --stat
        </Button>
        <span style={{ ...MONO, fontSize: 12, color: 'var(--text-secondary)' }}>{path}</span>
      </div>
      {listing ? (
        <Outcome
          result={listing.result}
          onWake={() =>
            runLs(inspectRequest(sandboxKey, 'ls', { path: listing.request.path }, true))
          }
        >
          {() => (
            <FileList
              entries={entries}
              onOpenDir={(name) => setPath(joinPath(path, name))}
              onOpenFile={(name) =>
                runView(inspectRequest(sandboxKey, 'cat', { path: joinPath(path, name) }))
              }
            />
          )}
        </Outcome>
      ) : (
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
          {lsCall.isPending ? '⏳ listing…' : ''}
        </div>
      )}
      {viewer ? (
        <div>
          <div style={LABEL}>
            {viewer.request.op === 'git'
              ? `git ${viewer.request.git ?? ''}`
              : (viewer.request.path ?? '')}
          </div>
          <Outcome
            result={viewer.result}
            onWake={() =>
              runView(
                inspectRequest(
                  sandboxKey,
                  viewer.request.op,
                  { path: viewer.request.path, git: viewer.request.git, stat: viewer.request.stat },
                  true,
                ),
              )
            }
          >
            {(text, truncated) => (
              <>
                <pre
                  style={{
                    ...MONO,
                    margin: '4px 0 0',
                    maxHeight: 420,
                    overflow: 'auto',
                    fontSize: 12,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    background: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 4,
                    padding: '8px 12px',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {text}
                </pre>
                {truncated ? (
                  <div style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>[truncated]</div>
                ) : null}
              </>
            )}
          </Outcome>
        </div>
      ) : null}
    </div>
  );
}
