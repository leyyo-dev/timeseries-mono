import { testTool } from '@leyyo/core/testing';
import type { SqlPostgresOptions } from '@leyyo/sql-postgres';

/** A key of the tests: `TIMESERIES_POSTGRES_*`, else `SQL_POSTGRES_*`, as the config falls back. */
const own = testTool.envOf('TIMESERIES_POSTGRES');
const shared = testTool.envOf('SQL_POSTGRES');
const key = (field: string): string | undefined => own[field] ?? shared[field];

const host = key('host');

/**
 * The server of the tests, from `TIMESERIES_POSTGRES_*` (`dsr.7.1`) with the fallback of the config to
 * `SQL_POSTGRES_*`; the password is read only from `TIMESERIES_POSTGRES_PASSWORD`, like a secret of the
 * config. `undefined` without a host, and the suites against a server are skipped.
 */
export const server: SqlPostgresOptions | undefined =
  host === undefined
    ? undefined
    : {
        host,
        port: Number(key('port') ?? '35435'),
        database: key('database') ?? 'postgres',
        user: key('user') ?? 'postgres',
        password: own['password'],
      };
