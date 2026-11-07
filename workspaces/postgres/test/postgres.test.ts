import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Token } from '@leyyo/core';
import { sqls, type SqlServerOptions } from '@leyyo/sql';
import { PostgresDatabase } from '@leyyo/sql-postgres';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { PostgresTimeseries } from '@leyyo/timeseries-postgres';

// Runs against a real server when TIMESCALE_URL is set
// (postgres://user:password@host:port/database, with or without the timescaledb extension);
// skipped otherwise.
const url = process.env['TIMESCALE_URL'];

/** The options of `.sql(...)` from a connection URL. */
function optionsOf(value: string): SqlServerOptions {
  const parsed = new URL(value);
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { port: Number(parsed.port) }),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

const SQL: SqlServerOptions = {
  host: '127.0.0.1',
  port: 1,
  database: 'x',
  user: 'x',
  password: 'x',
};

describe.skipIf(url === undefined)('[2] PostgreSQL server', () => {
  const sql = PostgresDatabase.create('timeseries-suite')
    .sql(url === undefined ? SQL : optionsOf(url))
    .attach();

  // Registered before the suite's own afterAll, so it runs after it (after hooks run in reverse
  // order): the suite drops its tables first.
  afterAll(async () => {
    await sql.close();
  });

  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      const setup = PostgresTimeseries.create(name).database(sql);
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
    },
    prepare: async (db, m) => {
      await db.query(
        `CREATE TABLE ${m} (time TIMESTAMPTZ NOT NULL, host TEXT NOT NULL, region TEXT, value DOUBLE PRECISION)`,
      );
      const { rows } = await db.query(
        "SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'",
      );
      if (rows.length > 0) {
        await db.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
        await db.query(`SELECT create_hypertable('${m}', 'time')`);
      }
    },
    drop: async (db, m) => {
      await db.query(`DROP TABLE ${m}`);
    },
    read: async (db, m) => {
      const { rows } = await db.query<{ time: Date; host: string; value: number }>(
        `SELECT time, host, value FROM ${m} ORDER BY time`,
      );
      return rows.map((r) => ({ time: r.time.getTime(), host: r.host, value: r.value }));
    },
    wrongQuery: (m) => `SELECT nope FROM ${m}`,
  });
});

describe('[3.1] setup and error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
    timeseries.$testReset();
  });

  it('[3.1.1] takes the database by its name, `default` without one, a token or itself', async () => {
    const main = PostgresDatabase.create().sql(SQL).attach();
    const reports = PostgresDatabase.create('reports').sql(SQL).attach();
    const token = new Token<PostgresDatabase>('reports-db');
    for (const setup of [
      PostgresTimeseries.create('a'),
      PostgresTimeseries.create('b').database('reports'),
      PostgresTimeseries.create('c').database(reports),
    ]) {
      await expect(setup.attach().connect()).rejects.toThrow(TimeseriesUnavailableError);
    }
    expect(main.isConnected).toBe(false);
    const byToken = PostgresTimeseries.create('d').database(token).attach();
    await expect(byToken.connect()).rejects.toThrow();
  });

  it('[3.1.2] a missing database stops connect with a developer error', async () => {
    const db = PostgresTimeseries.create().database('missing').attach();
    await expect(db.connect()).rejects.toMatchObject({ code: 'leyyo.sql.not-found' });
  });

  it('[3.1.3] maps the errors of pg through the mapping of @leyyo/sql-postgres', () => {
    const db = PostgresTimeseries.create().attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    // Before connect the database is not known: everything is TimeseriesDatabaseError.
    expect(db.mapError(pgError('42P01'))).toBeInstanceOf(TimeseriesDatabaseError);
    (db as unknown as { _resolved: PostgresDatabase })._resolved = PostgresDatabase.create('pg')
      .sql(SQL)
      .attach();
    expect(db.mapError(pgError('42P01'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(pgError('23502'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(pgError('28P01'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(pgError('ECONNREFUSED'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(pgError('XX000'))).toBeInstanceOf(TimeseriesDatabaseError);
  });
});
