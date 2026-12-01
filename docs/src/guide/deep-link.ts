import { NODE_ID_PATTERN } from './kinds';
import type { Graph } from './schema';

// #id, #tour, #tour-<n> (1-based in the URL, 0-based in state), SH-1, TR-7.

export type HashTarget =
  | { kind: 'none' }
  | { kind: 'node'; id: string }
  | { kind: 'tour'; step: number }
  | { kind: 'unknown'; id: string }
  /** Not a valid node id: never echoed back, so a crafted hash cannot reach the notice. */
  | { kind: 'invalid' };

function isIndexAnchor(id: string): boolean {
  return id === 'index' || id === 'index-heading' || id === 'tour-heading';
}

export function parseHash(hash: string, graph: Pick<Graph, 'nodes' | 'tour'>): HashTarget {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw === '') return { kind: 'none' };
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    // A malformed escape (%E0%A4%A) is not a valid id either; keep the raw text.
    id = raw;
  }
  const last = graph.tour.steps.length - 1;
  if (last >= 0) {
    if (id === 'tour') return { kind: 'tour', step: 0 };
    const m = /^tour-(\d+)$/.exec(id);
    if (m?.[1]) return { kind: 'tour', step: Math.min(Math.max(Number(m[1]) - 1, 0), last) };
  }
  // GuideIndex's own anchors (#index, #index-heading, #tour-heading) are page links, not nodes.
  if (isIndexAnchor(id)) return { kind: 'none' };
  if (!NODE_ID_PATTERN.test(id)) return { kind: 'invalid' };
  return graph.nodes.some((n) => n.id === id) ? { kind: 'node', id } : { kind: 'unknown', id };
}

export function formatHash(target: HashTarget): string {
  switch (target.kind) {
    case 'node':
    case 'unknown':
      return `#${target.id}`;
    case 'tour':
      return `#tour-${target.step + 1}`;
    default:
      return '';
  }
}

/** CP-8, F15: `${siteUrl}/guide#<id>`. */
export function shareUrl(siteUrl: string, id: string): string {
  return `${siteUrl.replace(/\/+$/, '')}/guide#${id}`;
}
