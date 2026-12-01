import { useRef, useState } from 'react';
import { renderInlineMarkdown } from '../../guide/markdown-lite';
import { type NodePanel, panelNeighbours } from '../../guide/panel-model';
import { membersLabel, nodeToken } from '../../guide/sections';
import { ANNOUNCE } from '../../guide/state';
import AnyLink from './AnyLink';
import styles from './app.module.css';
import type { DetailPanelProps } from './DetailPanel';
import type { LinkComponentType } from './GuideIndex';
import KindGlyph from './KindGlyph';

// The larger blocks of the click panel: the snippet with its copy fallback (F11), the
// neighbour groups (F12), a hub's members and connected sections, the glossary terms, and
// "Where it lives" / "Read more" (plan D8).

export function Snippet({
  snippet,
  Link,
  copy,
  announce,
}: {
  snippet: NonNullable<NodePanel['snippet']>;
  Link: LinkComponentType;
  copy: DetailPanelProps['copy'];
  announce: DetailPanelProps['announce'];
}) {
  const code = useRef<HTMLElement>(null);
  const onCopy = async () => {
    if (await copy(snippet.code)) {
      announce('Snippet copied.');
      return;
    }
    // F11: when the clipboard refuses, select the text so Ctrl+C works.
    const el = code.current;
    const selection = globalThis.getSelection?.();
    if (el && selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    announce(ANNOUNCE.copyFailed);
  };
  return (
    <div data-field="snippet" className={styles.snippet}>
      <div className={styles.snippetBar}>
        <span className={styles.mono}>{snippet.lang}</span>
        <button type="button" className={styles.textButton} onClick={onCopy}>
          Copy
        </button>
      </div>
      <pre>
        <code ref={code}>{snippet.code}</code>
      </pre>
      <p className={styles.from}>
        From: <Link to={snippet.from}>{snippet.from}</Link>
      </p>
    </div>
  );
}

export function Neighbours({
  model,
  graph,
  onOpen,
  onHover,
}: Pick<DetailPanelProps, 'graph' | 'onOpen' | 'onHover'> & { model: NodePanel }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const groups = expanded.size > 0 ? panelNeighbours(graph, model.id, expanded) : model.neighbours;
  if (groups.length === 0) return null;
  return (
    <div data-field="neighbours">
      {groups.map((group) => (
        <section key={group.label} aria-label={group.label}>
          <h3 className={styles.groupHeading}>
            {group.label} <span className={styles.count}>{group.count}</span>
          </h3>
          <ul className={styles.neighbourRows}>
            {group.rows.map((row) => (
              <li key={`${row.node.id}-${row.edge.kind}-${row.edge.source}`}>
                <button
                  type="button"
                  className={styles.neighbour}
                  onClick={() => onOpen(row.node.id)}
                  onFocus={() => onHover(row.node.id)}
                  onBlur={() => onHover(null)}
                >
                  <span className={styles.neighbourName}>
                    <KindGlyph kind={row.node.kind} token={nodeToken(row.node)} />
                    {row.node.title}
                  </span>
                  <span className={styles.why}>{row.edge.why}</span>
                </button>
              </li>
            ))}
          </ul>
          {group.hasMore ? (
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setExpanded(new Set([...expanded, group.label]))}
            >
              Show all {group.count}
            </button>
          ) : null}
        </section>
      ))}
    </div>
  );
}

type OpenProps = Pick<DetailPanelProps, 'onOpen' | 'onHover'>;

/** A hub's members (a section's concepts, or the root's sections), each with its lead. */
export function Members({ model, onOpen, onHover }: OpenProps & { model: NodePanel }) {
  if (model.members.length === 0) return null;
  return (
    <section data-field="members" aria-label={membersLabel(model.kind.kind)}>
      <h3 className={styles.groupHeading}>
        {membersLabel(model.kind.kind)} <span className={styles.count}>{model.members.length}</span>
      </h3>
      <ul className={styles.neighbourRows}>
        {model.members.map((m) => (
          <li key={m.id}>
            <button
              type="button"
              className={styles.neighbour}
              onClick={() => onOpen(m.id)}
              onFocus={() => onHover(m.id)}
              onBlur={() => onHover(null)}
            >
              <span className={styles.neighbourName}>
                <KindGlyph
                  kind={model.kind.kind === 'root' ? 'section' : 'concept'}
                  token={m.token}
                />
                {m.title}
              </span>
              <span className={styles.why}>{m.lead}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A section hub's "Connected sections": each linked section and the concept links behind it. */
export function Connections({ model, onOpen, onHover }: OpenProps & { model: NodePanel }) {
  if (model.connections.length === 0) return null;
  return (
    <section data-field="connections" aria-label="Connected sections">
      <h3 className={styles.groupHeading}>
        Connected sections <span className={styles.count}>{model.connections.length}</span>
      </h3>
      <ul className={styles.neighbourRows}>
        {model.connections.map((c) => (
          <li key={c.section.id}>
            <button
              type="button"
              className={styles.neighbour}
              onClick={() => onOpen(c.section.id)}
              onFocus={() => onHover(c.section.id)}
              onBlur={() => onHover(null)}
            >
              <span className={styles.neighbourName}>
                <KindGlyph kind="section" token={c.section.token} />
                {c.section.title}
              </span>
              {c.links.map((l) => (
                <span key={`${l.from.id}-${l.to.id}`} className={styles.why}>
                  {l.from.title} ↔ {l.to.title}: {l.why}
                </span>
              ))}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The glossary: one term per row, linked to its node when it has one. */
export function Terms({
  model,
  Link,
  onOpen,
}: Pick<DetailPanelProps, 'onOpen'> & { model: NodePanel; Link: LinkComponentType }) {
  if (model.terms.length === 0) return null;
  return (
    <dl data-field="terms" className={styles.terms}>
      {model.terms.map((t) => (
        <div key={t.term}>
          <dt>
            {t.see ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() => t.see && onOpen(t.see.id)}
              >
                {t.term}
              </button>
            ) : (
              t.term
            )}
          </dt>
          <dd>{renderInlineMarkdown(t.text, Link)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** "Where it lives" (repo paths on GitHub) and "Read more" (docs pages). */
export function WhereAndMore({ model, Link }: { model: NodePanel; Link: LinkComponentType }) {
  return (
    <>
      {model.where.length > 0 ? (
        <section data-field="where" aria-label="Where it lives">
          <h3 className={styles.groupHeading}>Where it lives</h3>
          <ul className={styles.whereRows}>
            {model.where.map((w) => (
              <li key={w.path}>
                {/* Same tab, like AnyLink's other external links. */}
                <a href={w.href} className={styles.mono}>
                  {w.path}
                </a>
                <span className={styles.why}>{renderInlineMarkdown(w.why, Link)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {model.readMore.length > 0 ? (
        <section data-field="links" aria-label="Read more" className={styles.links}>
          <h3 className={styles.groupHeading}>Read more</h3>
          <ul>
            {model.readMore.map((l) => (
              <li key={l.href}>
                <AnyLink link={l} Link={Link} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
