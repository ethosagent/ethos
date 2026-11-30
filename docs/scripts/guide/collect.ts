// Disk -> GuideSources. Every file is parsed through Zod; a failed parse throws with the file path.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  EDGE_KINDS,
  LinkSchema,
  SNIPPET_LANGS,
  TourChapterSchema,
  TourStepSchema,
} from '../../src/guide/schema';
import type {
  AuthoredNodeInfo,
  GuideConfig,
  GuideSources,
  LayerInfo,
  PackageInfo,
  PersonalityInfo,
} from './build';
import { collectPages } from './pages';

function parseOrThrow<T>(schema: z.ZodType<T>, data: unknown, file: string): T {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  const issues = r.error.issues.map(
    (i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`,
  );
  throw new Error(`${file}: ${issues.join('; ')}`);
}

function readJson(path: string, rel: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${rel}: not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
}

function readYaml(path: string, rel: string): unknown {
  try {
    return parseYaml(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new Error(`${rel}: not valid YAML (${e instanceof Error ? e.message : String(e)})`);
  }
}

const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();
const subdirs = (p: string) =>
  isDir(p)
    ? readdirSync(p)
        .sort()
        .filter((d) => d !== 'node_modules' && isDir(join(p, d)))
    : [];

// --- workspace -------------------------------------------------------------

const PackageJsonSchema = z.object({
  name: z.string().min(1),
  version: z.string().default('0.0.0'),
  description: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
});

function collectPackages(root: string): PackageInfo[] {
  const dirs: string[] = [];
  for (const base of ['apps', 'extensions', 'packages']) {
    for (const d of subdirs(join(root, base))) {
      const dir = `${base}/${d}`;
      if (existsSync(join(root, dir, 'package.json'))) dirs.push(dir);
      else if (base === 'packages') {
        // packages/safety/* is a group, not a package.
        for (const c of subdirs(join(root, dir))) {
          if (existsSync(join(root, dir, c, 'package.json'))) dirs.push(`${dir}/${c}`);
        }
      }
    }
  }
  return dirs.sort().map((dir) => {
    const rel = `${dir}/package.json`;
    const p = parseOrThrow(PackageJsonSchema, readJson(join(root, rel), rel), rel);
    const specs = { ...p.peerDependencies, ...p.optionalDependencies, ...p.dependencies };
    const deps = Object.entries(specs)
      .filter(([, v]) => v.startsWith('workspace:'))
      .map(([k]) => k)
      .sort();
    return {
      dir,
      name: p.name,
      version: p.version,
      ...(p.description ? { description: p.description } : {}),
      deps,
    };
  });
}

// --- archcheck layers --------------------------------------------------------

const LayersSchema = z.object({
  layers: z.array(
    z.object({
      layer: z.string(),
      match: z.union([z.string(), z.array(z.string())]),
      mayImport: z.union([z.literal('*'), z.array(z.string())]),
      statement: z.string(),
    }),
  ),
});

function collectLayers(root: string): LayerInfo[] {
  const rel = '.archcheck/generated/graph.config.cjs';
  const path = join(root, rel);
  if (!existsSync(path)) {
    throw new Error(`${rel}: missing; run \`pnpm arch:emit\` to generate archcheck's output`);
  }
  // The file is archcheck's own CommonJS output; `createRequire` is the only way to load it from here.
  const loaded: unknown = createRequire(join(root, 'package.json'))(path);
  return parseOrThrow(LayersSchema, loaded, rel).layers.map((l) => ({
    layer: l.layer,
    match: Array.isArray(l.match) ? l.match : [l.match],
    mayImport: l.mayImport,
    statement: l.statement,
  }));
}

// --- personalities -----------------------------------------------------------

// Tolerant on purpose: system and archived personalities have other shapes and are never shown.
const optString = z.string().optional().catch(undefined);
const PersonalityConfigSchema = z.looseObject({
  name: optString,
  description: optString,
  'model.default': optString,
  model: optString,
});
const ToolsetSchema = z.array(z.string()).catch([]);

function collectPersonalities(root: string): PersonalityInfo[] {
  const base = 'extensions/personalities/data';
  const out: PersonalityInfo[] = [];
  for (const id of subdirs(join(root, base))) {
    const cfgRel = `${base}/${id}/config.yaml`;
    if (!existsSync(join(root, cfgRel))) continue;
    const cfg = parseOrThrow(PersonalityConfigSchema, readYaml(join(root, cfgRel), cfgRel), cfgRel);
    const toolRel = `${base}/${id}/toolset.yaml`;
    const tools = existsSync(join(root, toolRel))
      ? parseOrThrow(ToolsetSchema, readYaml(join(root, toolRel), toolRel), toolRel)
      : [];
    const model = cfg['model.default'] ?? cfg.model;
    out.push({
      id,
      ...(cfg.name ? { name: cfg.name } : {}),
      ...(cfg.description ? { description: cfg.description } : {}),
      ...(model ? { model } : {}),
      tools,
    });
  }
  return out;
}

// --- hand-authored content ---------------------------------------------------

const SnippetSchema = z.strictObject({
  lang: z.enum(SNIPPET_LANGS),
  code: z.string().min(1),
  from: z.string().min(1),
});

const ConfigSchema = z.strictObject({
  personalities: z.array(z.string()).default([]),
  extensions: z.array(z.string()).default([]),
  tools: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        title: z.string().min(1).optional(),
        summary: z.string().min(1),
        body: z.string().optional(),
        docs: LinkSchema,
        source: LinkSchema.optional(),
        snippet: SnippetSchema.optional(),
      }),
    )
    .default([]),
  docs: z.array(z.string()).default([]),
  layerDocs: LinkSchema.optional(),
  personalityDocs: LinkSchema.optional(),
  workspaceDocs: z.record(z.string(), LinkSchema).optional(),
});

const AuthoredFrontMatterSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('concept'),
  title: z.string().min(1),
  summary: z.string().min(1),
  docs: LinkSchema.nullable(),
  links: z.array(LinkSchema).default([]),
  snippet: SnippetSchema.optional(),
  edges: z
    .array(z.strictObject({ to: z.string().min(1), kind: z.enum(EDGE_KINDS), why: z.string() }))
    .default([]),
});

// The chapter and step counts are V5/V14's job, so an empty tour parses here.
const TourFileSchema = z.strictObject({
  chapters: z.array(TourChapterSchema),
  steps: z.array(TourStepSchema),
});

function collectConfig(root: string): GuideConfig {
  const rel = 'docs/guide/guide.config.yaml';
  const path = join(root, rel);
  const raw = existsSync(path) ? readYaml(path, rel) : {};
  return parseOrThrow(ConfigSchema, raw ?? {}, rel);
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
      summary: fm.summary,
      body: (m[2] ?? '').trim(),
      docs: fm.docs,
      links: fm.links,
      ...(fm.snippet ? { snippet: fm.snippet } : {}),
      edges: fm.edges,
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
    packages: collectPackages(root),
    layers: collectLayers(root),
    personalities: collectPersonalities(root),
    pages: isDir(contentDir) ? collectPages(contentDir) : [],
    authored: collectAuthored(root),
    tour,
    config: collectConfig(root),
  };
}
