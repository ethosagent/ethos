import { z } from 'zod';
import {
  ACCENTS,
  DOC_KINDS,
  EDGE_KINDS,
  isAllowedHref,
  isReservedId,
  NODE_ID_PATTERN,
  NODE_KINDS,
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
      if (/^#/m.test(text)) ctx.addIssue({ code: 'custom', message: 'headings are not allowed' });
      if (text.includes('<')) ctx.addIssue({ code: 'custom', message: 'HTML is not allowed' });
      if (text.includes('![')) ctx.addIssue({ code: 'custom', message: 'images are not allowed' });
      for (const m of text.matchAll(/\]\(([^)]*)\)/g)) {
        if (!isAllowedHref(m[1] ?? '')) {
          ctx.addIssue({ code: 'custom', message: `link href not allowed: ${m[1]}` });
        }
      }
    });
}

export const NodeSchema = z
  .strictObject({
    id: refId.refine((id) => !isReservedId(id), {
      message: 'reserved id (page anchor): tour, tour-*, index, map, nodes, __docusaurus',
    }),
    kind: z.enum(NODE_KINDS),
    title: z.string().min(1).max(60),
    subtitle: z.string().min(1).max(80).optional(),
    summary: z.string().min(1).max(160),
    body: markdownLite(1200),
    docs: LinkSchema.nullable(),
    links: z.array(LinkSchema).max(5),
    source: LinkSchema.optional(),
    meta: z
      .array(z.strictObject({ label: z.string().min(1).max(20), value: z.string().max(60) }))
      .max(6),
    snippet: z
      .strictObject({
        lang: z.enum(SNIPPET_LANGS),
        code: z.string().min(1).max(400),
        from: hrefSchema.refine((h) => h.startsWith('/docs/'), {
          message: 'from must be a /docs/… page',
        }),
      })
      .optional(),
    docKind: z.enum(DOC_KINDS).optional(),
    accent: z.enum(ACCENTS).optional(),
    origin: z.enum(['generated', 'authored']),
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
    weight: z.number().finite().min(0),
  })
  .superRefine((n, ctx) => {
    if (n.kind === 'doc' && n.docKind === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['docKind'],
        message: 'docKind is required on a doc node',
      });
    }
    if (n.kind !== 'doc' && n.docKind !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['docKind'],
        message: 'docKind is only allowed on a doc node',
      });
    }
    if (n.kind === 'personality' && n.accent === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['accent'],
        message: 'accent is required on a personality node',
      });
    }
    if (n.kind !== 'personality' && n.accent !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['accent'],
        message: 'accent is only allowed on a personality node',
      });
    }
  });

export const EdgeSchema = z.strictObject({
  source: refId,
  target: refId,
  kind: z.enum(EDGE_KINDS),
  why: z.string().min(1).max(100),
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
  version: z.literal(2),
  nodes: z.array(NodeSchema),
  edges: z.array(EdgeSchema),
  tour: TourSchema,
  bounds: z.strictObject({ x: range, y: range, z: range }),
});

export type Link = z.infer<typeof LinkSchema>;
export type GraphNode = z.infer<typeof NodeSchema>;
export type GraphEdge = z.infer<typeof EdgeSchema>;
export type TourChapter = z.infer<typeof TourChapterSchema>;
export type TourStep = z.infer<typeof TourStepSchema>;
export type Tour = z.infer<typeof TourSchema>;
export type Graph = z.infer<typeof GraphSchema>;
