import type { SqlCheck } from '@ethosagent/types';
import type { CheckRunPlan } from './sandbox';

/** Env var the caller fills with the resolved DSN. Never inlined into `run`. */
export const SQL_DSN_ENV = 'ETHOS_CHECK_DSN';

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Compile a `sql` check into a read-only driver command. The query travels as ARGV (psql -c,
 * sqlite3 positional, clickhouse --query, mysql -e), never on stdin: sqlite3's shell treats `/`
 * and `go` lines and `.` commands on stdin as directives (spec.ts also refuses those).
 *
 * Read-only is enforced by the client (PGOPTIONS default_transaction_read_only, sqlite -readonly,
 * clickhouse --readonly=1, mysql SET SESSION TRANSACTION READ ONLY), which is what guards the
 * shapes the text gate cannot see (WITH ... DELETE, SELECT ... INTO, side-effect functions).
 * mysql: the DSN is a my.cnf `[client]` body (lines such as `host=db`, `user=ro`,
 * `password=...`) handed to `--defaults-extra-file` through process substitution, so it is never
 * word-split or glob-expanded and the password never appears in argv (pinned by
 * sql-check.test.ts). clickhouse takes it as a connection string. The caller adds
 * `ETHOS_CHECK_DSN` to env.
 */
export function compileSqlCheck(
  c: SqlCheck,
  image: string,
): Pick<CheckRunPlan, 'image' | 'run' | 'env' | 'network'> {
  const q = shq(c.query.replace(/;\s*$/, '').trim());
  const dsn = `"$${SQL_DSN_ENV}"`;
  switch (c.driver) {
    case 'postgres':
      return {
        image,
        env: { PGOPTIONS: '-c default_transaction_read_only=on' },
        network: 'bridge',
        run: `psql ${dsn} -v ON_ERROR_STOP=1 --csv -c ${q}`,
      };
    case 'sqlite':
      return { image, env: {}, network: 'none', run: `sqlite3 -readonly -csv ${dsn} ${q}` };
    case 'clickhouse':
      return {
        image,
        env: {},
        network: 'bridge',
        run: `clickhouse-client --readonly=1 --format CSVWithNames ${dsn} --query ${q}`,
      };
    case 'mysql':
      return {
        image,
        env: {},
        network: 'bridge',
        run: `mysql --defaults-extra-file=<(printf '[client]\\n%s\\n' ${dsn}) --batch -e ${shq(`SET SESSION TRANSACTION READ ONLY; ${c.query.replace(/;\s*$/, '').trim()}`)}`,
      };
  }
}
