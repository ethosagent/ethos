import type { ComponentType, ReactNode } from 'react';
import { isHub } from '../../guide/kinds';
import { renderInlineMarkdown, renderMarkdownLite } from '../../guide/markdown-lite';
import type { NeighbourGroup } from '../../guide/neighbours';
import { connections, panelNeighbours } from '../../guide/panel-model';
import type { Graph, GraphNode } from '../../guide/schema';
import {
  badgeLabel,
  displayTitle,
  membersLabel,
  membersOf,
  nodeIndex,
  nodeToken,
  rootNode,
  sectionGroups,
} from '../../guide/sections';
import AnyLink from './AnyLink';
import styles from './index.module.css';

// Server-rendered text index of the whole map (D6, SH-5, PF-11, plan D8): the root, then each
// section under a heading in its colour, its concepts and the glossary. It renders the same
// field set as the click panel for every node, so the content never depends on the canvas or
// on JavaScript. Only types are imported from the schema: zod must stay out of the route chunk
// (index-ssr.test.ts pins that).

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

/** The default body renderer: MarkdownLite, so `**bold**` and `code` render as in the panel. */
function MarkdownLiteBody({ text, LinkComponent }: MarkdownProps) {
  return <>{renderMarkdownLite(text, LinkComponent)}</>;
}

type SubHeading = 'h4' | 'h5';

function Neighbours({
  groups,
  LinkComponent,
  Sub,
}: {
  groups: NeighbourGroup[];
  LinkComponent: LinkComponentType;
  Sub: SubHeading;
}) {
  if (groups.length === 0) return null;
  return (
    <div className={styles.neighbours}>
      {groups.map((group) => (
        <section key={group.label}>
          <Sub className={styles.groupLabel}>
            {group.label} <span className={styles.count}>{group.count}</span>
          </Sub>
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
  graph,
  node,
  LinkComponent,
  Markdown,
}: {
  graph: Graph;
  node: GraphNode;
  LinkComponent: LinkComponentType;
  Markdown: MarkdownComponentType;
}) {
  const token = `var(${nodeToken(node)})`;
  const hub = isHub(node.kind);
  const members = membersOf(graph, node);
  const Heading = hub ? 'h3' : 'h4';
  // One level below the article heading, so no level is skipped.
  const Sub: SubHeading = hub ? 'h4' : 'h5';
  const linked = connections(graph, node.id);
  const more = [...(node.docs ? [node.docs] : []), ...node.links];
  return (
    <article
      id={node.id}
      className={styles.node}
      data-kind={node.kind}
      style={{ borderLeftColor: token }}
    >
      <Heading
        className={hub ? styles.h3 : styles.nodeTitle}
        style={hub ? { color: token } : undefined}
      >
        {displayTitle(node)}
      </Heading>
      <p className={styles.meta}>
        <span className={styles.kind} style={{ color: token }}>
          {badgeLabel(node, graph)}
        </span>
      </p>
      <p className={styles.lead}>{renderInlineMarkdown(node.lead, LinkComponent)}</p>
      {node.summary ? <p className={styles.summary}>{node.summary}</p> : null}
      {node.body.trim() !== '' ? (
        <div className={styles.body}>
          <Markdown text={node.body} LinkComponent={LinkComponent} />
        </div>
      ) : null}
      {members.length > 0 ? (
        <>
          <Sub className={styles.groupLabel}>{membersLabel(node.kind)}</Sub>
          <ul className={styles.rows}>
            {members.map((m) => (
              <li key={m.id}>
                <LinkComponent to={`#${m.id}`}>{displayTitle(m)}</LinkComponent>
                <span className={styles.why}>{m.lead}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {linked.length > 0 ? (
        <>
          <Sub className={styles.groupLabel}>Connected sections</Sub>
          <ul className={styles.rows}>
            {linked.map((c) => (
              <li key={c.section.id}>
                <LinkComponent to={`#${c.section.id}`}>{c.section.title}</LinkComponent>
                {c.links.map((l) => (
                  <span key={`${l.from.id}-${l.to.id}`} className={styles.why}>
                    {l.from.title} ↔ {l.to.title}: {l.why}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {(node.terms ?? []).length > 0 ? (
        <dl className={styles.dl}>
          {(node.terms ?? []).map((t) => (
            <div key={t.term}>
              <dt>{t.see ? <LinkComponent to={`#${t.see}`}>{t.term}</LinkComponent> : t.term}</dt>
              <dd>{renderInlineMarkdown(t.text, LinkComponent)}</dd>
            </div>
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
      <Neighbours
        groups={panelNeighbours(graph, node.id, new Set(), Infinity)}
        LinkComponent={LinkComponent}
        Sub={Sub}
      />
      {node.where.length > 0 ? (
        <>
          <Sub className={styles.groupLabel}>Where it lives</Sub>
          <ul className={styles.rows}>
            {node.where.map((w) => (
              <li key={w.path}>
                <a href={w.href} className={styles.mono}>
                  {w.path}
                </a>
                <span className={styles.why}>{renderInlineMarkdown(w.why, LinkComponent)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {more.length > 0 ? (
        <>
          <Sub className={styles.groupLabel}>Read more</Sub>
          <ul className={styles.rows}>
            {more.map((l) => (
              <li key={l.href}>
                <AnyLink link={l} Link={LinkComponent} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {node.source ? (
        <p className={styles.links}>
          <AnyLink link={node.source} Link={LinkComponent} />
        </p>
      ) : null}
    </article>
  );
}

export default function GuideIndex({ graph, LinkComponent, Markdown }: GuideIndexProps) {
  const Md = Markdown ?? MarkdownLiteBody;
  const byId = nodeIndex(graph);
  const indexed = graph.tour.steps.map((step, i) => ({ step, n: i + 1 }));
  const root = rootNode(graph);

  return (
    <div className={styles.root}>
      <h1 className={styles.h1}>The Ethos map</h1>
      <p className={styles.intro}>
        Ethos in seven coloured sections, the ideas inside each one in plain words, and a glossary.
        The text below carries the same detail as the 3D map, so it works without JavaScript.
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
          Every section, in text
        </h2>
        {root ? (
          <NodeArticle graph={graph} node={root} LinkComponent={LinkComponent} Markdown={Md} />
        ) : null}
        {sectionGroups(graph).map(({ hub, members }) => (
          <section key={hub.id} aria-label={displayTitle(hub)}>
            <NodeArticle graph={graph} node={hub} LinkComponent={LinkComponent} Markdown={Md} />
            {members.map((node) => (
              <NodeArticle
                key={node.id}
                graph={graph}
                node={node}
                LinkComponent={LinkComponent}
                Markdown={Md}
              />
            ))}
          </section>
        ))}
      </section>
    </div>
  );
}
