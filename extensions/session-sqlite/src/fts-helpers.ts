// FTS query and snippet helpers for `SQLiteSessionStore.searchMessages`.

export function escapeFtsQuery(query: string): string {
  // Wrap in quotes to treat as a phrase; escape internal quotes
  return `"${query.replace(/"/g, '""')}"`;
}

export function extractSnippet(content: string, query: string): string {
  const lower = content.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx < 0) return content.slice(0, 200);
  const start = Math.max(0, idx - 50);
  const end = Math.min(content.length, idx + 150);
  return content.slice(start, end);
}
