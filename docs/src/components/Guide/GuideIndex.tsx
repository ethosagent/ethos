import { type ComponentType, Fragment, type ReactNode } from 'react';
import { KIND_STYLE } from '../../guide/kinds';
import { renderMarkdownLite } from '../../guide/markdown-lite';
import { groupNeighbours, type NeighbourGroup } from '../../guide/neighbours';
import { DOCS_EMPTY_TEXT } from '../../guide/panel-model';
import type { Graph, GraphNode, Link } from '../../guide/schema';
import styles from './index.module.css';

// Server-rendered text index of the whole map (D6, SH-5, PF-11). It renders the
// same field set as the click panel for every node, so the content never
// depends on the canvas or on JavaScript. Only types are imported from the
// schema: zod must stay out of the route chunk (index-ssr.test.ts pins that).

export type LinkProps = { to: string; children?: ReactNode };
export type LinkComponentType = ComponentType<LinkProps>;
export type MarkdownProps = { text: string; LinkComponent: LinkComponentType };
export type MarkdownComponentType = ComponentType<MarkdownProps>;

export interface GuideIndexProps {
  graph: Graph;
  /** `@docusaurus/Link` in the page; a plain anchor in tests. */
  LinkComponent: LinkComponentType;
  /** Overrides the MarkdownLite renderer; the default is `renderMarkdownLite`. */
  Markdown?: MarkdownComponentType;
}

const KIND_ORDER = [
  'concept',
  'personality',
  'layer',
  'package',
  'app',
  'extension-family',
  'extension',
  'tool',
  'doc',
] as const satisfies readonly GraphNode['kind'][];

/** The default body renderer: MarkdownLite, so `**bold**` and `code` render as in the panel. */
function MarkdownLiteBody({ text, LinkComponent }: MarkdownProps) {
  return <>{renderMarkdownLite(text, LinkComponent)}</>;
}

function AnyLink({ link, LinkComponent }: { link: Link; LinkComponent: LinkComponentType }) {
  if (link.href.startsWith('/')) return <LinkComponent to={link.href}>{link.label}</LinkComponent>;
  return (
    <a href={link.href} rel="noopener">
      {link.label}
    </a>
  );
}

function Neighbours({
  groups,
  LinkComponent,
}: {
  groups: NeighbourGroup[];
  LinkComponent: LinkComponentType;
}) {
  if (groups.length === 0) return null;
  return (
    <div className={styles.neighbours}>
      {groups.map((group) => (
        <section key={group.label}>
          <h5 className={styles.groupLabel}>
            {group.label} <span className={styles.count}>{group.count}</span>
          </h5>
          <ul className={styles.rows}>
            {group.rows.map((r) => (
              <li key={`${r.node.id}-${r.edge.why}`}>
                <LinkComponent to={`#${r.node.id}`}>{r.node.title}</LinkComponent>
                <span className={styles.why}>{r.edge.why}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function NodeArticle({
  node,
  groups,
  LinkComponent,
  Markdown,
}: {
  node: GraphNode;
  groups: NeighbourGroup[];
  LinkComponent: LinkComponentType;
  Markdown: MarkdownComponentType;
}) {
  return (
    <article id={node.id} className={styles.node}>
      <h4 className={styles.nodeTitle}>{node.title}</h4>
      <p className={styles.meta}>
        <span className={styles.kind}>{KIND_STYLE[node.kind].label}</span>
        {node.docKind ? <span className={styles.mono}> · {node.docKind}</span> : null}
        {node.subtitle ? <span className={styles.mono}> · {node.subtitle}</span> : null}
      </p>
      <p className={styles.summary}>{node.summary}</p>
      <div className={styles.body}>
        <Markdown text={node.body} LinkComponent={LinkComponent} />
      </div>
      {node.meta.length > 0 ? (
        <dl className={styles.dl}>
          {node.meta.map((m) => (
            <Fragment key={m.label}>
              <dt>{m.label}</dt>
              <dd>{m.value}</dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
      {node.snippet ? (
        <>
          <pre className={styles.code}>
            <code>{node.snippet.code}</code>
          </pre>
          <p className={styles.from}>
            From <LinkComponent to={node.snippet.from}>{node.snippet.from}</LinkComponent>
          </p>
        </>
      ) : null}
      <p className={styles.links}>
        {node.docs ? (
          <>
            Read the docs: <LinkComponent to={node.docs.href}>{node.docs.label}</LinkComponent>
          </>
        ) : (
          DOCS_EMPTY_TEXT
        )}
      </p>
      {node.links.length > 0 ? (
        <ul className={styles.rows}>
          {node.links.map((l) => (
            <li key={l.href}>
              <AnyLink link={l} LinkComponent={LinkComponent} />
            </li>
          ))}
        </ul>
      ) : null}
      {node.source ? (
        <p className={styles.links}>
          <AnyLink link={node.source} LinkComponent={LinkComponent} />
        </p>
      ) : null}
      <Neighbours groups={groups} LinkComponent={LinkComponent} />
    </article>
  );
}

export default function GuideIndex({ graph, LinkComponent, Markdown }: GuideIndexProps) {
  const Md = Markdown ?? MarkdownLiteBody;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const indexed = graph.tour.steps.map((step, i) => ({ step, n: i + 1 }));

  return (
    <div className={styles.root}>
      <h1 className={styles.h1}>The Ethos map</h1>
      <p className={styles.intro}>
        Every Ethos concept, package, personality and docs page, with the links between them. The
        list below carries the same detail as the 3D map, so it works without JavaScript.
      </p>

      <section id="tour" aria-labelledby="tour-heading">
        <h2 id="tour-heading" className={styles.h2}>
          Guided tour
        </h2>
        {graph.tour.chapters.map((chapter) => {
          const steps = indexed.filter((s) => s.step.chapter === chapter.id);
          if (steps.length === 0) return null;
          return (
            <div key={chapter.id}>
              <h3 className={styles.h3}>{chapter.title}</h3>
              <ol start={steps[0]?.n} className={styles.steps}>
                {steps.map(({ step, n }) => (
                  <li key={n} id={`tour-${n}`}>
                    <strong>{step.title}</strong>
                    <Md text={step.text} LinkComponent={LinkComponent} />
                    <LinkComponent to={`#${step.node}`}>
                      {byId.get(step.node)?.title ?? step.node}
                    </LinkComponent>
                  </li>
                ))}
              </ol>
            </div>
          );
        })}
      </section>

      <section id="index" aria-labelledby="index-heading">
        <h2 id="index-heading" className={styles.h2}>
          Every node, in text
        </h2>
        {KIND_ORDER.map((kind) => {
          const list = graph.nodes.filter((n) => n.kind === kind);
          if (list.length === 0) return null;
          return (
            <section key={kind} aria-labelledby={`kind-${kind}`}>
              <h3 id={`kind-${kind}`} className={styles.h3}>
                {KIND_STYLE[kind].label} <span className={styles.count}>{list.length}</span>
              </h3>
              {list.map((node) => (
                <NodeArticle
                  key={node.id}
                  node={node}
                  groups={groupNeighbours(graph, node.id, new Set(), Infinity)}
                  LinkComponent={LinkComponent}
                  Markdown={Md}
                />
              ))}
            </section>
          );
        })}
      </section>
    </div>
  );
}
