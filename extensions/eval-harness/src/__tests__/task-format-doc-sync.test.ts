// Drift gate for docs/content/using/reference/eval-task-format.md: every field
// of `EvalTaskSchema` (top level and nested, including `checker.all[]` items)
// must have a row in the page, and the row's Required cell must match the
// schema (rows of the `{#task-fields}` section only). Adding, renaming or loosening a field without the page fails here.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EvalTaskSchema } from '../suite/schema';

const PAGE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../docs/content/using/reference/eval-task-format.md',
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `path` → required, for every object property; array items are written `path[]`. */
function collectFields(root: unknown): Map<string, boolean> {
  const out = new Map<string, boolean>();
  if (!isRecord(root)) throw new Error('schema is not an object');
  const defs = isRecord(root.$defs) ? root.$defs : {};
  const walk = (node: unknown, prefix: string, seen: ReadonlySet<string>): void => {
    if (!isRecord(node)) return;
    if (typeof node.$ref === 'string') {
      if (seen.has(node.$ref)) return;
      walk(defs[node.$ref.replace('#/$defs/', '')], prefix, new Set([...seen, node.$ref]));
      return;
    }
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const props = isRecord(node.properties) ? node.properties : {};
    for (const [key, child] of Object.entries(props)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      out.set(path, required.has(key));
      walk(child, path, seen);
      if (isRecord(child) && child.items !== undefined) walk(child.items, `${path}[]`, seen);
    }
  };
  walk(root, '', new Set());
  return out;
}

function docRows(): Map<string, string> {
  const rows = new Map<string, string>();
  const page = readFileSync(PAGE, 'utf8');
  const start = page.indexOf('{#task-fields}');
  if (start === -1) throw new Error('page has no {#task-fields} section');
  const end = page.indexOf('\n## ', start);
  for (const line of page.slice(start, end === -1 ? undefined : end).split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    const path = /^`([^`]+)`$/.exec(cells[1] ?? '')?.[1];
    if (path !== undefined) rows.set(path, (cells[3] ?? '').toLowerCase());
  }
  return rows;
}

describe('eval task format page', () => {
  const fields = collectFields(z.toJSONSchema(EvalTaskSchema, { io: 'input' }));
  const rows = docRows();

  it('reads the schema fields it expects to check', () => {
    expect(fields.has('env.image')).toBe(true);
    expect(fields.has('checker.all')).toBe(true);
    expect(fields.size).toBeGreaterThan(15);
  });

  it('documents every field of EvalTaskSchema', () => {
    const missing = [...fields.keys()].filter((path) => !rows.has(path));
    expect(missing).toEqual([]);
  });

  it('marks each field required or optional as the schema does', () => {
    const wrong = [...fields]
      .filter(([path, required]) => rows.has(path) && rows.get(path) !== (required ? 'yes' : 'no'))
      .map(([path]) => path);
    expect(wrong).toEqual([]);
  });

  it('lists no field the schema lacks', () => {
    const extra = [...rows.keys()].filter((path) => !fields.has(path));
    expect(extra).toEqual([]);
  });
});
