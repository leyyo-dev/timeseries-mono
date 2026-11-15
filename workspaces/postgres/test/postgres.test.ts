import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, envSource, registry, Sealed } from '@leyyo/core';
import { sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import {
  TIMESERIES_POSTGRES_CONFIG,
  TimeseriesPostgres,
  TimeseriesPostgresConfig,
} from '@leyyo/timeseries-postgres';
import { server } from './server.ts';

// Runs against a real server when TIMESERIES_POSTGRES_HOST (or SQL_POSTGRES_HOST) is set, with
// TIMESERIES_POSTGRES_PASSWORD (with or without the timescaledb extension); skipped otherwise.

// Nothing listens here, so a connection opened to it fails.
const SQL: SqlServerOptions = {
  host: '127.0.0.1',
  port: 1,
  database: 'x',
  user: 'x',
  password: 'x',
  connectTimeoutMs: 500,
};

describe.skipIf(server === undefined)('[2] PostgreSQL server', () => {
  // The time series connections share this attached connection (dsr.5.5); attached when the suite
  // runs, so a skipped suite leaves the pool empty.
  let sql: SqlPostgres | undefined;
  beforeAll(() => {
    sql = SqlPostgres.create('timeseries-suite')
      .configure(server ?? SQL)
      .attach();
  });

  // Registered before the suite's own afterAll, so it runs after it (after hooks run in reverse
  // order): the suite drops its tables first.
  afterAll(async () => {
    await sql?.close();
  });

  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesPostgres.create(name)
        .configure({
          ...(server ?? SQL),
          ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }),
        })
        .attach();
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
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[3.1.1] shares an attached connection with the same parameters, else opens its own', async () => {
    const root = SqlPostgres.create('app').configure(SQL).attach();
    const opened = vi.spyOn(root, 'connect').mockResolvedValue();
    const shared = TimeseriesPostgres.create('shared').configure(SQL).attach();
    // Shared: the root is opened (the stub leaves it closed, so its pool is not there yet).
    await assert.rejects(shared.connect(), testMatch.error({ code: 'leyyo.sql.not-open' }));
    assert.equal(opened.mock.calls.length, 1);
    assert.equal(shared.database, root);
    const other = TimeseriesPostgres.create('other')
      .configure({ ...SQL, database: 'y' })
      .attach();
    await assert.rejects(other.connect(), TimeseriesUnavailableError);
    assert.equal(other.database, undefined);
  });

  test('[3.1.2] several matching connections stop connect with a developer error', async () => {
    SqlPostgres.create('one').configure(SQL).attach();
    SqlPostgres.create('two').configure(SQL).attach();
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({ code: 'leyyo.timeseries.ambiguous-share' }),
    );
  });

  test('[3.1.3] maps the errors of pg through the mapping of @leyyo/sql-postgres', () => {
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    // Before connect the connection is not known: everything is TimeseriesDatabaseError.
    assert.ok(db.mapError(pgError('42P01')) instanceof TimeseriesDatabaseError);
    (db as unknown as { _database: SqlPostgres })._database = SqlPostgres.create('pg')
      .configure(SQL)
      .$leyyo.build();
    assert.ok(db.mapError(pgError('42P01')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(pgError('23502')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(pgError('28P01')) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(pgError('57014')) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(pgError('ECONNREFUSED')) instanceof TimeseriesUnavailableError);
    assert.ok(db.mapError(pgError('XX000')) instanceof TimeseriesDatabaseError);
  });

  test('[3.1.4] the config falls back to SQL_POSTGRES_*, except the secret password', async () => {
    vi.stubEnv('SQL_POSTGRES_HOST', 'db');
    vi.stubEnv('SQL_POSTGRES_DATABASE', 'app');
    vi.stubEnv('SQL_POSTGRES_USER', 'app');
    vi.stubEnv('SQL_POSTGRES_PASSWORD', 'not-read');
    vi.stubEnv('TIMESERIES_POSTGRES_TIME_COLUMN', 'at');
    for (const key of ['PGHOST', 'PGDATABASE', 'PGUSER']) {
      vi.stubEnv(key, undefined);
    }
    for (const field of ['HOST', 'DATABASE', 'USER', 'PASSWORD']) {
      vi.stubEnv(`TIMESERIES_POSTGRES_${field}`, undefined);
    }
    const db = TimeseriesPostgres.create().configure(TIMESERIES_POSTGRES_CONFIG).attach();
    config.load({ sources: [envSource()] });
    const options = db.$leyyo.options();
    testMatch.like(options, { host: 'db', database: 'app', user: 'app', timeColumn: 'at' });
    assert.equal(options.password, undefined);
    const empty = TimeseriesPostgres.create('none').configure(TIMESERIES_POSTGRES_CONFIG).attach();
    vi.stubEnv('SQL_POSTGRES_HOST', undefined);
    config.$testReset();
    config.load({ sources: [envSource()] });
    await assert.rejects(empty.connect(), ConfigLoadError);
  });

  test('[3.1.5] a duplicate key and a failed integrity rule are TimeseriesQueryError', () => {
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    (db as unknown as { _database: SqlPostgres })._database = SqlPostgres.create('pg')
      .configure(SQL)
      .$leyyo.build();
    // unique_violation, not_null_violation, foreign_key_violation, check_violation
    for (const code of ['23505', '23502', '23503', '23514']) {
      assert.ok(db.mapError(pgError(code)) instanceof TimeseriesQueryError);
    }
  });
});

describe('[3.2] sealed fields', () => {
  test('[3.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesPostgresConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, testMatch.someOf(['timeColumn']));
    testMatch.same(
      sealed.filter((f) => ['maxBatchPoints'].includes(f ?? '')),
      [],
    );
  });
});

/** Five points of a measurement, a second apart. */
const fivePoints = (m: string) =>
  Array.from({ length: 5 }, (_, index) => ({
    measurement: m,
    tags: { host: 'a' },
    fields: { value: index },
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
  }));

describe.skipIf(server === undefined)('[3.3] row limit', () => {
  afterEach(() => {
    timeseries.$testReset();
    sqls.$testReset();
  });

  test('[3.3.1] a query and a range of more rows than maxRows stop with TimeseriesTooManyRowsError; the pool goes on', async () => {
    const db = TimeseriesPostgres.create('rows')
      .configure({ ...(server ?? SQL), maxRows: 3 })
      .attach();
    await db.connect();
    const m = `rows_${String(Date.now())}`;
    try {
      const error = await testTool.rejectionOf(db.query('SELECT generate_series(1, 5000000) AS x'));
      assert.ok(error instanceof TimeseriesTooManyRowsError);
      testMatch.like(error.params, {
        op: 'query',
        maxRows: 3,
      });
      assert.equal((await db.query('SELECT generate_series(1, 3) AS x')).rows.length, 3);
      await db.query(
        `CREATE TABLE ${m} (time TIMESTAMPTZ NOT NULL, host TEXT, value DOUBLE PRECISION)`,
      );
      await db.write(fivePoints(m));
      assert.ok(
        (await testTool.rejectionOf(
          db.range({
            measurement: m,
            field: 'value',
            from: new Date(Date.UTC(2026, 0, 1)),
            to: new Date(Date.UTC(2026, 0, 2)),
          }),
        )) instanceof TimeseriesTooManyRowsError,
      );
      const one = await db.range({
        ...{
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        },
        aggregate: { fn: 'avg', everyMs: 60_000 },
      });
      assert.equal(one[0]?.points.length, 1);
    } finally {
      await db.query(`DROP TABLE IF EXISTS ${m}`).catch(() => undefined);
      await db.close();
    }
  });
});
