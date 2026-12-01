import { unifiedDiff, variantFiles } from '../../lib/learning';

function LockGlyph() {
  return (
    <svg
      aria-hidden="true"
      width={12}
      height={12}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.5 7.5h9v6.5h-9zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5" />
    </svg>
  );
}

export function DiffView({
  before,
  after,
  core,
}: {
  before: string | null;
  after: string;
  /** Expression only: the Core, shown greyed and locked above the diff. */
  core: string | null;
}) {
  const lines = unifiedDiff(before, after);
  return (
    <div className="learning-diff" data-testid="learning-diff">
      {core !== null && (
        <>
          <div className="learning-locked" data-testid="learning-locked">
            <LockGlyph /> Core never changes here
          </div>
          {core.split('\n').map((text, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: Core lines have no id; order is fixed
              key={`core:${i}`}
              className="learning-diff-line learning-diff-core"
            >
              {`  ${text}`}
            </div>
          ))}
        </>
      )}
      {lines.map((line, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no id; order is fixed
          key={i}
          className={`learning-diff-line learning-diff-${line.kind}`}
          data-kind={line.kind}
        >
          {`${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '} ${line.text}`}
        </div>
      ))}
    </div>
  );
}

export function VariantFiles({ content }: { content: string }) {
  return (
    <ul className="learning-sub" data-testid="learning-variant-files">
      {variantFiles(content).map((f) => (
        <li key={f.rel}>
          <span className="learning-mono">{f.rel}</span> —{' '}
          {f.action === 'write' ? 'rewritten' : 'removed'}
        </li>
      ))}
    </ul>
  );
}
