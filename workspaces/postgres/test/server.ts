import type { SqlPostgresOptions } from '@leyyo/sql-postgres';

/** A key of the tests: `TIMESERIES_POSTGRES_*`, else `SQL_POSTGRES_*`, as the config falls back. */
const key = (field: string): string | undefined =>
  process.env[`TIMESERIES_POSTGRES_${field}`] ?? process.env[`SQL_POSTGRES_${field}`];

const host = key('HOST');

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
        port: Number(key('PORT') ?? '5432'),
        database: key('DATABASE') ?? 'postgres',
        user: key('USER') ?? 'postgres',
        password: process.env['TIMESERIES_POSTGRES_PASSWORD'],
      };
