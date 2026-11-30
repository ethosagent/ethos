import type { Link as LinkData } from '../../guide/schema';
import type { LinkComponentType } from './GuideIndex';

// One link renderer for the click panel and the text index: a docs route goes through the
// router's Link, anything else is a plain anchor.

export default function AnyLink({ link, Link }: { link: LinkData; Link: LinkComponentType }) {
  if (link.href.startsWith('/')) return <Link to={link.href}>{link.label}</Link>;
  // Same tab, like every other external link on the docs site (no target, so no rel needed).
  return <a href={link.href}>{link.label}</a>;
}
