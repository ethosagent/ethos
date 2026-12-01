import BrowserOnly from '@docusaurus/BrowserOnly';
import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import { useHistory, useLocation } from '@docusaurus/router';
import useBaseUrl from '@docusaurus/useBaseUrl';
import useBrokenLinks from '@docusaurus/useBrokenLinks';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import { lazy, type ReactNode, Suspense } from 'react';
import GuideIndex from '../components/Guide/GuideIndex';
import GuideLoading from '../components/Guide/GuideLoading';
import { pageAnchors } from '../guide/anchors';
import { GRAPH } from '../guide/generated/graph';

// The route of the Ethos map (D1). GuideIndex is always server-rendered, so the page reads
// without JavaScript and owns the only h1. The DOM shell is a lazy chunk, and the 3D scene is
// a third chunk that GuideApp requests only in 3D mode (no-static-three.test.ts pins that).

const LazyGuideApp = lazy(() => import('../components/Guide/GuideApp'));

const TITLE = 'The Ethos map';
const DESCRIPTION =
  'Ethos in seven coloured sections on one 3D map: the ideas inside each, a glossary and a guided tour.';
const OG_IMAGE = '/img/og/guide.png';

function jsonLd(pageUrl: string, siteUrl: string): string {
  const payload = {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: TITLE,
    description: DESCRIPTION,
    url: pageUrl,
    isPartOf: { '@type': 'WebSite', name: 'Ethos', url: siteUrl },
    numberOfItems: GRAPH.nodes.length,
  };
  return JSON.stringify(payload).replace(/<\/script>/gi, '<\\/script>');
}

function LiveMap(): ReactNode {
  const location = useLocation();
  const history = useHistory();
  const { siteConfig } = useDocusaurusContext();
  return (
    <Suspense fallback={<GuideLoading />}>
      <LazyGuideApp
        graph={GRAPH}
        LinkComponent={Link}
        siteUrl={siteConfig.url}
        location={location}
        history={history}
      />
    </Suspense>
  );
}

// Docusaurus counts only the anchors it is told about, and GuideIndex's ids are plain ids.
// Without this every `#<node>` link on the page would fail onBrokenAnchors (anchors.test.ts).
function useCollectAnchors(): void {
  const { collectAnchor } = useBrokenLinks();
  for (const id of pageAnchors(GRAPH)) collectAnchor(id);
}

export default function GuidePage(): ReactNode {
  useCollectAnchors();
  const { siteConfig } = useDocusaurusContext();
  const image = useBaseUrl(OG_IMAGE, { absolute: true });
  const pageUrl = useBaseUrl('/guide', { absolute: true });
  return (
    <Layout title={TITLE} description={DESCRIPTION}>
      {/* @docusaurus/theme-common is not a docs dependency, so PageMetadata's image is set here. */}
      <Head>
        <meta property="og:image" content={image} />
        <meta name="twitter:image" content={image} />
        <script type="application/ld+json">{jsonLd(pageUrl, siteConfig.url)}</script>
      </Head>
      <BrowserOnly fallback={<GuideLoading />}>{() => <LiveMap />}</BrowserOnly>
      <GuideIndex graph={GRAPH} LinkComponent={Link} />
    </Layout>
  );
}
