import { type ReactNode, useEffect, useRef, useState } from 'react';
import { shareUrl } from '../../guide/deep-link';
import { renderMarkdownLite } from '../../guide/markdown-lite';
import type { NeighbourGraph } from '../../guide/neighbours';
import type { EdgePanel, NodePanel, PanelModel } from '../../guide/panel-model';
import { ANNOUNCE } from '../../guide/state';
import AnyLink from './AnyLink';
import styles from './app.module.css';
import type { LinkComponentType } from './GuideIndex';
import KindGlyph from './KindGlyph';
import { Neighbours, Snippet } from './PanelParts';

// The click panel (plan "Click panel spec"). It renders the PanelModel from panel-model.ts
// and nothing else, so panel-ssr.test.ts and GuideIndex show the same fields.
// F1 close, F2 crumbs, F3 badge, F4 title, F5 subtitle, F6 tour stop, F7 tour text,
// F8 summary, F9 body, F10 meta, F11 snippet, F12 neighbours, F13 docs, F14 source, F15 copy.

export type Placement = 'drawer' | 'sheet';

/** A 360px drawer from 1024px, a bottom sheet below (CP-10). `medium` is the under-1024px query. */
export function placementFor(medium: boolean): Placement {
  return medium ? 'sheet' : 'drawer';
}

export interface DetailPanelProps {
  model: PanelModel;
  graph: NeighbourGraph;
  placement: Placement;
  siteUrl: string;
  LinkComponent: LinkComponentType;
  onClose(): void;
  onOpen(id: string): void;
  onBack(): void;
  onStartTour(step: number): void;
  /** F12: focusing a neighbour row sets `hovered`, so the 3D label shows. */
  onHover(id: string | null): void;
  copy(text: string): Promise<boolean>;
  announce(message: string): void;
}

function useFocusHeading(key: string) {
  const heading = useRef<HTMLHeadingElement>(null);
  // CP-9: focus moves into the panel when it opens or switches node.
  useEffect(() => {
    if (key !== '') heading.current?.focus({ preventScroll: true });
  }, [key]);
  return heading;
}

function Frame({
  placement,
  label,
  onClose,
  children,
}: {
  placement: Placement;
  label: string;
  onClose(): void;
  children: ReactNode;
}) {
  return (
    <aside className={styles.panel} data-placement={placement} aria-label={label}>
      <button
        type="button"
        className={styles.closeButton}
        aria-label="Close panel"
        onClick={onClose}
      >
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
          <path d="M2 2 L10 10 M10 2 L2 10" stroke="currentColor" strokeWidth="1.5" fill="none" />
        </svg>
      </button>
      {children}
    </aside>
  );
}

function CopyLink({
  id,
  siteUrl,
  copy,
  announce,
}: Pick<DetailPanelProps, 'siteUrl' | 'copy' | 'announce'> & { id: string }) {
  return (
    <button
      type="button"
      className={styles.button}
      onClick={async () =>
        announce((await copy(shareUrl(siteUrl, id))) ? ANNOUNCE.linkCopied : ANNOUNCE.copyFailed)
      }
    >
      Copy link
    </button>
  );
}

function EdgeBody(props: DetailPanelProps & { model: EdgePanel }) {
  const { model, onOpen, onClose, placement } = props;
  const heading = useFocusHeading(model.shareId + model.target.id);
  return (
    <Frame placement={placement} label="Link details" onClose={onClose}>
      <h2 ref={heading} tabIndex={-1} className={styles.title}>
        {model.heading}
      </h2>
      <p className={styles.edgeEnds}>
        <button type="button" className={styles.textButton} onClick={() => onOpen(model.source.id)}>
          {model.source.title}
        </button>
        <span aria-hidden="true"> → </span>
        <button type="button" className={styles.textButton} onClick={() => onOpen(model.target.id)}>
          {model.target.title}
        </button>
      </p>
      <p className={styles.edgeLabel}>{model.label}</p>
      <p data-field="why">{model.why}</p>
      <div className={styles.actions}>
        <CopyLink id={model.shareId} {...props} />
      </div>
    </Frame>
  );
}

function NodeBody(props: DetailPanelProps & { model: NodePanel }) {
  const { model, LinkComponent: Link, onClose, onOpen, onBack, onStartTour, placement } = props;
  const [bodyOpen, setBodyOpen] = useState(false);
  const heading = useFocusHeading(model.id);
  const body = model.body;
  const bodyText = body && (!body.collapsible || bodyOpen ? body.full : body.preview);
  return (
    <Frame placement={placement} label={`${model.title} details`} onClose={onClose}>
      {model.breadcrumbs.length > 0 ? (
        <nav className={styles.crumbs} aria-label="Breadcrumbs">
          <button type="button" className={styles.textButton} onClick={onBack}>
            Back
          </button>
          <ol>
            {model.breadcrumbs.map((c) => (
              <li key={c.id}>
                {c.current ? (
                  <span aria-current="page">{c.title}</span>
                ) : (
                  <button type="button" className={styles.textButton} onClick={() => onOpen(c.id)}>
                    {c.title}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </nav>
      ) : null}
      <p className={styles.badge} data-field="kind" style={{ color: `var(${model.kind.token})` }}>
        <KindGlyph kind={model.kind.kind} token={model.kind.token} />
        <span>{model.kind.label}</span>
      </p>
      <h2 ref={heading} tabIndex={-1} className={styles.title}>
        {model.title}
      </h2>
      {model.subtitle ? <p className={styles.subtitle}>{model.subtitle}</p> : null}
      {model.tourStop ? (
        <p className={styles.tourStop} data-field="tour-stop">
          {model.tourStop.label}
          {model.tourStop.startHere ? (
            <>
              {' '}
              <button
                type="button"
                className={styles.textButton}
                onClick={() => model.tourStop && onStartTour(model.tourStop.step)}
              >
                Start tour here
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      {model.tourText ? (
        <div className={styles.tourText} data-field="tour-text">
          <h3 className={styles.tourTitle}>{model.tourText.title}</h3>
          {renderMarkdownLite(model.tourText.text, Link)}
        </div>
      ) : null}
      <p className={styles.summary}>{model.summary}</p>
      {body && bodyText !== null ? (
        <div data-field="body" className={styles.body}>
          {renderMarkdownLite(bodyText, Link)}
          {body.collapsible ? (
            <button
              type="button"
              className={styles.textButton}
              aria-expanded={bodyOpen}
              onClick={() => setBodyOpen(!bodyOpen)}
            >
              {bodyOpen ? 'Show less' : 'Show more'}
            </button>
          ) : null}
        </div>
      ) : null}
      {model.meta.length > 0 ? (
        <dl data-field="meta" className={styles.meta}>
          {model.meta.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {model.snippet ? (
        <Snippet snippet={model.snippet} Link={Link} copy={props.copy} announce={props.announce} />
      ) : null}
      <Neighbours model={model} graph={props.graph} onOpen={onOpen} onHover={props.onHover} />
      <div data-field="links" className={styles.links}>
        {model.docs ? (
          <p>
            Read the docs: <AnyLink link={model.docs} Link={Link} /> →
          </p>
        ) : (
          <p>{model.docsEmpty}</p>
        )}
        {model.links.length > 0 ? (
          <ul>
            {model.links.map((l) => (
              <li key={l.href}>
                <AnyLink link={l} Link={Link} />
              </li>
            ))}
          </ul>
        ) : null}
        {model.source ? (
          <p data-field="source">
            <AnyLink link={model.source} Link={Link} />
          </p>
        ) : null}
      </div>
      <div className={styles.actions}>
        <CopyLink id={model.shareId} {...props} />
      </div>
    </Frame>
  );
}

export default function DetailPanel(props: DetailPanelProps) {
  const { model } = props;
  // Keyed by node: expansion state and focus reset when another node opens.
  return model.mode === 'edge' ? (
    <EdgeBody {...props} model={model} key={`edge-${model.shareId}-${model.target.id}`} />
  ) : (
    <NodeBody {...props} model={model} key={model.id} />
  );
}
