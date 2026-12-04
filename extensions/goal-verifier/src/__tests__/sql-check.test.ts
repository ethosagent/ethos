// biome-ignore-all lint/suspicious/noTemplateCurlyInString: secret references are literal `${secrets:NAME}` tokens, not JS templates.
import type { SqlCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { validateCheckSpec } from '../spec';
import { compileSqlCheck } from '../sql-check';

const IMAGE = `sqlimg@sha256:${'b'.repeat(64)}`;
const sql = (over: Partial<SqlCheck> = {}): SqlCheck => ({
  id: 's1',
  kind: 'sql',
  description: 'rows',
  driver: 'postgres',
  dsn: '${secrets:PG_DSN}',
  query: 'SELECT count(*) FROM users',
  expect: { op: 'equals', value: '1' },
  ...over,
});

describe('compileSqlCheck', () => {
  it('sql postgres compiles read-only with PGOPTIONS', () => {
    const c = compileSqlCheck(sql(), IMAGE);
    expect(c.image).toBe(IMAGE);
    expect(c.env.PGOPTIONS).toBe('-c default_transaction_read_only=on');
    expect(c.run).toBe(
      `psql "$ETHOS_CHECK_DSN" -v ON_ERROR_STOP=1 --csv -c 'SELECT count(*) FROM users'`,
    );
    expect(c.network).toBe('bridge');
  });

  it('sqlite -readonly, query as a positional argument, no network', () => {
    const c = compileSqlCheck(sql({ driver: 'sqlite' }), IMAGE);
    expect(c.run).toBe(`sqlite3 -readonly -csv "$ETHOS_CHECK_DSN" 'SELECT count(*) FROM users'`);
    expect(c.network).toBe('none');
  });

  it('clickhouse is --readonly=1 with --query', () => {
    const c = compileSqlCheck(sql({ driver: 'clickhouse' }), IMAGE);
    expect(c.run).toContain('--readonly=1');
    expect(c.run).toContain(`--query 'SELECT count(*) FROM users'`);
  });

  it('mysql prefixes SET SESSION TRANSACTION READ ONLY and uses -e', () => {
    const c = compileSqlCheck(sql({ driver: 'mysql' }), IMAGE);
    expect(c.run).toContain(`-e 'SET SESSION TRANSACTION READ ONLY; SELECT count(*) FROM users'`);
  });

  it('mysql reads the DSN as a quoted option file, never word-split or in argv', () => {
    const c = compileSqlCheck(sql({ driver: 'mysql' }), IMAGE);
    expect(c.run).toContain(
      `--defaults-extra-file=<(printf '[client]\\n%s\\n' "$ETHOS_CHECK_DSN")`,
    );
    expect(c.run).not.toMatch(/\$ETHOS_CHECK_DSN(?!")/);
    expect(c.run).not.toMatch(/--password|-p\S/);
  });

  it('never feeds the query on stdin', () => {
    for (const driver of ['postgres', 'sqlite', 'clickhouse', 'mysql'] as const) {
      const run = compileSqlCheck(sql({ driver }), IMAGE).run;
      expect(run).not.toMatch(/<<|<\s|\|\s*(psql|sqlite3|mysql|clickhouse)/);
    }
  });

  it('single-quotes the query so the shell never expands it', () => {
    const c = compileSqlCheck(
      sql({ query: `SELECT '$HOME', $(id) FROM t WHERE n = 'o''k'` }),
      IMAGE,
    );
    expect(c.run).toContain(
      `'SELECT '\\''$HOME'\\'', $(id) FROM t WHERE n = '\\''o'\\'''\\''k'\\'''`,
    );
  });

  it('a trailing semicolon is dropped (the spec gate allows one)', () => {
    expect(compileSqlCheck(sql({ query: 'SELECT 1 ;\n' }), IMAGE).run).toContain(`-c 'SELECT 1'`);
  });

  it('the DSN is never part of the compiled command or env', () => {
    const c = compileSqlCheck(sql(), IMAGE);
    expect(JSON.stringify(c)).not.toContain('PG_DSN');
    expect(c.run).toContain('$ETHOS_CHECK_DSN');
  });

  it('multi-statement already rejected upstream', () => {
    const r = validateCheckSpec(
      { version: 1, checks: [sql({ query: 'SELECT 1; DROP TABLE users' })], rubric: [] },
      { configuredDrivers: new Set(['postgres']) },
    );
    expect(r.ok).toBe(false);
  });
});
