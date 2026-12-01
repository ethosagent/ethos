// Disk -> GuideSources. Every file is parsed through Zod; a failed parse throws with the file path.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  LinkSchema,
  SECTION_IDS,
  SNIPPET_LANGS,
  TermSchema,
  TourChapterSchema,
  TourStepSchema,
} from '../../src/guide/schema';
import type { AuthoredNodeInfo, GuideConfig, GuideSources, WhereInput } from './build';
import { collectPages } from './pages';

function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, file: string): T {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const issues = r.error.issues.map(
    (i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`,
  );
  throw new Error(`${file}: ${issues.join('; ')}`);
}

function readYaml(path: string, rel: string): unknown {
  try {
    return parseYaml(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${rel}: not valid YAML (${e instanceof Error ? e.message : String(e)})`);
  }
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

// --- hand-authored content ---------------------------------------------------

const SnippetSchema = z.strictObject({
  lang: z.enum(SNIPPET_LANGS),
  code: z.string().min(1),
  from: z.string().min(1),
});

const HubSchema = {
  title: z.string().min(1),
  lead: z.string().min(1),
  docs: LinkSchema.optional(),
  links: z.array(LinkSchema).optional(),
};

const ConfigSchema = z.strictObject({
  root: z.strictObject(HubSchema),
  sections: z.array(
    z.strictObject({ id: z.enum(SECTION_IDS), ...HubSchema, members: z.array(z.string().min(1)) }),
  ),
});

const AuthoredFrontMatterSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  lead: z.string().min(1),
  summary: z.string().min(1),
  docs: LinkSchema.nullable(),
  links: z.array(LinkSchema).default([]),
  snippet: SnippetSchema.optional(),
  where: z.array(z.strictObject({ path: z.string().min(1), why: z.string().min(1) })).default([]),
  related: z.array(z.strictObject({ to: z.string().min(1), why: z.string() })).default([]),
  terms: z.array(TermSchema).optional(),
});

// The chapter and step counts are V5/V14's job, so an empty tour parses here.
const TourFileSchema = z.strictObject({
  chapters: z.array(TourChapterSchema),
  steps: z.array(TourStepSchema),
});

function collectConfig(root: string): GuideConfig {
  const rel = 'docs/guide/guide.config.yaml';
  const path = join(root, rel);
  if (!existsSync(path)) throw new Error(`${rel} is missing; the map needs its sections`);
  return parseOrThrow(ConfigSchema, readYaml(path, rel), rel);
}

/** What a "Where it lives" path is on disk; a missing one fails V9 with the node and the path. */
function resolveWhere(root: string, w: { path: string; why: string }): WhereInput {
  const full = join(root, w.path);
  const type = !existsSync(full) ? 'missing' : statSync(full).isDirectory() ? 'dir' : 'file';
  return { path: w.path, why: w.why, type };
}

function collectAuthored(root: string): AuthoredNodeInfo[] {
  const dir = 'docs/guide/nodes';
  const files = existsSync(join(root, dir))
    ? readdirSync(join(root, dir))
        .filter((f) => f.endsWith('.md'))
        .sort()
    : [];
  return files.map((f) => {
    const rel = `${dir}/${f}`;
    const text = readFileSync(join(root, rel), 'utf8');
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) throw new Error(`${rel}: missing YAML front matter`);
    let front: unknown;
    try {
      front = parseYaml(m[1] ?? '');
    } catch (e) {
      throw new Error(
        `${rel}: front matter is not valid YAML (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    const fm = parseOrThrow(AuthoredFrontMatterSchema, front, rel);
    if (fm.id !== f.slice(0, -'.md'.length)) {
      throw new Error(
        `${rel}: id "${fm.id}" must equal the file name "${f.slice(0, -'.md'.length)}"`,
      );
    }
    return {
      id: fm.id,
      title: fm.title,
      lead: fm.lead,
      summary: fm.summary,
      body: (m[2] ?? '').trim(),
      docs: fm.docs,
      links: fm.links,
      ...(fm.snippet ? { snippet: fm.snippet } : {}),
      where: fm.where.map((w) => resolveWhere(root, w)),
      related: fm.related,
      ...(fm.terms ? { terms: fm.terms } : {}),
    };
  });
}

export function collectSources(root: string): GuideSources {
  const tourRel = 'docs/guide/tour.yaml';
  const tourPath = join(root, tourRel);
  const tour = existsSync(tourPath)
    ? parseOrThrow(TourFileSchema, readYaml(tourPath, tourRel), tourRel)
    : { chapters: [], steps: [] };
  const contentDir = join(root, 'docs/content');
  return {
    pages: isDir(contentDir) ? collectPages(contentDir) : [],
    authored: collectAuthored(root),
    tour,
    config: collectConfig(root),
  };
}
