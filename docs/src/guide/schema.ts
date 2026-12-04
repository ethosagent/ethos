import { z } from 'zod';
import {
  EDGE_KINDS,
  GITHUB_PREFIX,
  isAllowedHref,
  isReservedId,
  markdownLiteIssues,
  NODE_ID_PATTERN,
  NODE_KINDS,
  SECTION_IDS,
  SNIPPET_LANGS,
} from './kinds';

// Zod runs in the generator only. The browser imports `import type` from here
// and the plain tables from ./kinds, so zod never reaches a route chunk.
export * from './kinds';

const hrefSchema = z.string().refine(isAllowedHref, {
  message: 'href must be a /docs/… route or a https://github.com/ethosagent/ethos/ URL',
});

export const LinkSchema = z.strictObject({ label: z.string().min(1).max(40), href: hrefSchema });

const refId = z.string().regex(NODE_ID_PATTERN, 'id must match /^[a-z0-9][a-z0-9-]{1,47}$/');

/** MarkdownLite: paragraphs, `- ` bullets, `code`, **bold**, [text](href). No headings, HTML or images. */
function markdownLite(max: number) {
  return z
    .string()
    .max(max)
    .superRefine((text, ctx) => {
      for (const message of markdownLiteIssues(text)) ctx.addIssue({ code: 'custom', message });
    });
}

/** "Where it lives": a repo path, its GitHub URL and one line on what is there. */
export const WhereSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(120)
    .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), {
      message: 'path must be repo-relative, with no `..`',
    }),
  href: hrefSchema.refine((h) => h.startsWith(GITHUB_PREFIX), {
    message: `where href must start with ${GITHUB_PREFIX}`,
  }),
  why: markdownLite(120).pipe(z.string().min(1)),
});

/** One glossary entry. `see` names the node that covers the term, when there is one (V15). */
export const TermSchema = z.strictObject({
  term: z.string().min(1).max(40),
  text: markdownLite(240).pipe(z.string().min(1)),
  see: refId.optional(),
});

export const NodeSchema = z
  .strictObject({
    id: refId.refine((id) => !isReservedId(id), {
      message:
        'reserved id (page anchor): tour, tour-*, index, index-heading, map, nodes, __docusaurus',
    }),
    kind: z.enum(NODE_KINDS),
    /** The section a concept or a section hub belongs to; absent on the root. */
    section: z.enum(SECTION_IDS).optional(),
    /** A section hub's 1-based place in SECTION_IDS. */
    number: z.number().int().min(1).max(SECTION_IDS.length).optional(),
    title: z.string().min(1).max(60),
    /** Plain language: what this is, in one or two sentences, before any detail. */
    lead: markdownLite(240).pipe(z.string().min(1)),
    /** The technical one-liner under the lead. Required on a concept. */
    summary: z.string().min(1).max(160).optional(),
    body: markdownLite(1200),
    /** A hub's members, in reading order: section hubs for the root, concepts for a section. */
    members: z.array(refId).max(12).optional(),
    terms: z.array(TermSchema).max(30).optional(),
    where: z.array(WhereSchema).max(8),
    docs: LinkSchema.nullable(),
    links: z.array(LinkSchema).max(5),
    source: LinkSchema.optional(),
    snippet: z
      .strictObject({
        lang: z.enum(SNIPPET_LANGS),
        code: z.string().min(1).max(400),
        from: hrefSchema.refine((h) => h.startsWith('/docs/'), {
          message: 'from must be a /docs/… page',
        }),
      })
      .optional(),
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    weight: z.number().finite().min(0),
  })
  .superRefine((n, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (n.kind === 'root') {
      if (n.section !== undefined) issue('section', 'the root has no section');
      if (n.members === undefined) issue('members', 'the root lists its section hubs');
    } else if (n.section === undefined) {
      issue(
        'section',
        `a ${n.kind} node needs a section: list it under a section's members in docs/guide/guide.config.yaml`,
      );
    }
    if (n.kind === 'section') {
      if (n.number === undefined) issue('number', 'a section hub needs its number');
      if (n.members === undefined) issue('members', 'a section hub lists its concepts');
    } else if (n.number !== undefined) {
      issue('number', 'number is only allowed on a section hub');
    }
    if (n.kind === 'concept') {
      if (n.members !== undefined) issue('members', 'members is only allowed on a hub');
      if (n.summary === undefined) issue('summary', 'a concept needs a summary');
    }
    if (n.terms !== undefined && n.kind !== 'concept') {
      issue('terms', 'terms are only allowed on a concept');
    }
  });

export const EdgeSchema = z
  .strictObject({
    source: refId,
    target: refId,
    kind: z.enum(EDGE_KINDS),
    why: z.string().min(1).max(100),
    /** On a `connects` edge: how many concept links between the two sections make it. */
    weight: z.number().int().min(1).optional(),
  })
  .superRefine((e, ctx) => {
    if ((e.kind === 'connects') !== (e.weight !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['weight'],
        message: 'weight is required on a connects edge and only allowed there',
      });
    }
  });

export const TourChapterSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1).max(40),
});

export const TourStepSchema = z.strictObject({
  node: refId,
  chapter: z.string().regex(/^[a-z0-9-]+$/),
  title: z.string().min(1).max(60),
  text: markdownLite(700),
  highlight: z.array(refId).max(6).optional(),
});

export const TourSchema = z.strictObject({
  chapters: z.array(TourChapterSchema).min(3).max(5),
  steps: z.array(TourStepSchema),
});

const range = z.tuple([z.number().finite(), z.number().finite()]);

export const GraphSchema = z.strictObject({
  version: z.literal(3),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
  tour: TourSchema,
  bounds: z.strictObject({ x: range, y: range, z: range }),
});

export type Link = z.infer<typeof LinkSchema>;
export type Where = z.infer<typeof WhereSchema>;
export type Term = z.infer<typeof TermSchema>;
export type GraphNode = z.infer<typeof NodeSchema>;
export type GraphEdge = z.infer<typeof EdgeSchema>;
export type TourChapter = z.infer<typeof TourChapterSchema>;
export type TourStep = z.infer<typeof TourStepSchema>;
export type Tour = z.infer<typeof TourSchema>;
export type Graph = z.infer<typeof GraphSchema>;
