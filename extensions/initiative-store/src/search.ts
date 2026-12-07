import type Database from '@ethosagent/sqlite';
import { snippet } from './rows';

export type SearchHit = { kind: 'finding' | 'brief' | 'exploration'; id: string; snippet: string };

/**
 * LIKE over findings.claim, briefs.body_md and explorations.question for one
 * personality, findings first, then briefs, then explorations. `%`, `_` and
 * `\` in `q` match literally. LIKE is ASCII case-insensitive; FTS5 is deferred
 * because FTS5 tables cannot be STRICT.
 */
export function searchInitiatives(
  db: Database.Database,
  personalityId: string,
  q: string,
  limit: number,
): SearchHit[] {
  const needle = q.trim();
  if (needle === '' || limit <= 0) return [];
  const pattern = `%${needle.replace(/[\\%_]/g, '\\$&')}%`;
  const sources = [
    {
      kind: 'finding',
      col: 'x.claim',
      sql: 'findings x JOIN explorations e ON e.id = x.exploration_id',
    },
    {
      kind: 'brief',
      col: 'x.body_md',
      sql: 'briefs x JOIN explorations e ON e.id = x.exploration_id',
    },
    {
      kind: 'exploration',
      col: 'x.question',
      sql: 'explorations x JOIN explorations e ON e.id = x.id',
    },
  ] as const;
  const out: SearchHit[] = [];
  for (const src of sources) {
    const rows = db
      .prepare(
        `SELECT x.id AS id, ${src.col} AS text FROM ${src.sql}
         JOIN initiatives i ON i.id = e.initiative_id
         WHERE i.personality_id = ? AND ${src.col} LIKE ? ESCAPE '\\'
         ORDER BY x.created_at, x.rowid LIMIT ?`,
      )
      .all(personalityId, pattern, limit - out.length) as Array<{ id: string; text: string }>;
    for (const r of rows) out.push({ kind: src.kind, id: r.id, snippet: snippet(r.text, needle) });
    if (out.length >= limit) break;
  }
  return out;
}
