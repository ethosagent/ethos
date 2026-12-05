import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { markdownPathFor } from '../../plugins/raw-markdown';
import { SITE_URL } from '../../site';
import { collectPages } from '../guide/pages';

// static/agent.md is hand-written; these tests keep it honest. Every `ethos <subcommand>` it names
// must be a top-level `case '<subcommand>':` in the CLI's dispatch, and every docs .md link must be
// a page the raw-markdown plugin writes.

const DOCS = join(__dirname, '..', '..');
const agentMd = readFileSync(join(DOCS, 'static', 'agent.md'), 'utf8');
const cliSource = readFileSync(join(DOCS, '..', 'apps', 'ethos', 'src', 'index.ts'), 'utf8');

describe('static/agent.md', () => {
  it('names only CLI subcommands that exist', () => {
    const known = new Set([...cliSource.matchAll(/case '([a-z][a-z0-9-]*)':/g)].map((m) => m[1]));
    const named = new Set([...agentMd.matchAll(/\bethos ([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
    expect(named.size).toBeGreaterThan(5);
    expect([...named].filter((c) => !known.has(c))).toEqual([]);
  });

  it('links only docs pages that have a .md twin', () => {
    const routes = new Set(
      collectPages(join(DOCS, 'content')).map((p) => `${SITE_URL}${markdownPathFor(p.route)}`),
    );
    const links = [...agentMd.matchAll(/https:\/\/ethosagent\.ai\/docs[^\s)]*/g)].map((m) => m[0]);
    expect(links.length).toBeGreaterThan(5);
    expect(links.filter((l) => !routes.has(l))).toEqual([]);
  });
});
