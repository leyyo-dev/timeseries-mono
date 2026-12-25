import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { sqls, type SqlServerOptions } from '@leyyo/sql';
import { SqlPostgres, type SqlPostgresOptions } from '@leyyo/sql-postgres';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries-testing';
import {
  TIMESERIES_POSTGRES_CONFIG,
  TimeseriesPostgres,
  TimeseriesPostgresConfig,
} from '@leyyo/timeseries-postgres';
import { vitestKit } from '@leyyo/test/vitest';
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

/** Puts `db` on a connection of `@leyyo/sql-postgres` that never opened, whose mapping it then uses. */
function openOn(db: TimeseriesPostgres): void {
  const pool = {};
  const inner = db as unknown as { _native: object; _databases: WeakMap<object, object> };
  inner._databases.set(pool, {
    database: SqlPostgres.create('pg').configure(SQL).$leyyo.build(),
    isOwned: false,
  });
  inner._native = pool;
}

describe.skipIf(server === undefined)('PostgreSQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-postgres',
    target: 'TimescaleDB on PostgreSQL 17 (timescale/timescaledb:latest-pg17)',
    kind: 'container',
  });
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

describe('setup and error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[timeseries-t105] shares an attached connection with the same parameters, also one that names the process scope, else opens its own', async () => {
    const root = SqlPostgres.create('app').configure(SQL).attach();
    const opened = vi.spyOn(root, 'connect').mockResolvedValue();
    const shared = TimeseriesPostgres.create('shared').configure(SQL).attach();
    // Shared: the root is opened (the stub leaves it closed, so its pool is not there yet).
    vi.spyOn(root, 'native', 'get').mockReturnValue({} as SqlPostgres['native']);
    await shared.connect();
    assert.equal(opened.mock.calls.length, 1);
    assert.ok(shared.database === root);
    const other = TimeseriesPostgres.create('other')
      .configure({ ...SQL, database: 'y' })
      .attach();
    await assert.rejects(other.connect(), TimeseriesUnavailableError);
    assert.equal(other.database, undefined);

    // `connectionScope: 'process'` is the default: named on one side only, still shared (sql-22).
    timeseries.$testReset();
    sqls.$testReset();
    const scoped = SqlPostgres.create('app')
      .configure({ ...SQL, connectionScope: 'process' })
      .attach();
    const scopedOpened = vi.spyOn(scoped, 'connect').mockResolvedValue();
    const second = TimeseriesPostgres.create('second').configure(SQL).attach();
    vi.spyOn(scoped, 'native', 'get').mockReturnValue({} as SqlPostgres['native']);
    await second.connect();
    assert.equal(scopedOpened.mock.calls.length, 1);
    assert.ok(second.database === scoped);
  });

  test('[timeseries-t106] several matching connections stop connect with a developer error', async () => {
    SqlPostgres.create('one').configure(SQL).attach();
    SqlPostgres.create('two').configure(SQL).attach();
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({ code: 'leyyo.timeseries.ambiguous-share' }),
    );
  });

  test('[timeseries-t107] maps the errors of pg through the mapping of @leyyo/sql-postgres', () => {
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    // Before connect the connection is not known: everything is TimeseriesDatabaseError.
    assert.ok(db.mapError(pgError('42P01')) instanceof TimeseriesDatabaseError);
    openOn(db);
    assert.ok(db.mapError(pgError('42P01')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(pgError('23502')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(pgError('28P01')) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(pgError('57014')) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(pgError('ECONNREFUSED')) instanceof TimeseriesUnavailableError);
    assert.ok(db.mapError(pgError('XX000')) instanceof TimeseriesDatabaseError);
  });

  test('[timeseries-t108] the config falls back to SQL_POSTGRES_*, except the secret password', async () => {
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

  test('[timeseries-t163] TIMESERIES_POSTGRES_EAGER opens the fork at start, SQL_POSTGRES_EAGER reaches it through the fallback, TIMESERIES_EAGER wins; an eager root connection is still shared', async () => {
    const keys = {
      TIMESERIES_POSTGRES_HOST: '127.0.0.1',
      TIMESERIES_POSTGRES_PORT: '1',
      TIMESERIES_POSTGRES_DATABASE: 'x',
      TIMESERIES_POSTGRES_USER: 'x',
      TIMESERIES_POSTGRES_PASSWORD: 'x',
    };
    /** Whether a fork read from these keys opens at start. */
    const isEagerWith = (extra: Record<string, string>): boolean => {
      timeseries.$testReset();
      config.$testReset();
      config.load({ sources: [testTool.source({ ...keys, ...extra })] });
      return TimeseriesPostgres.create()
        .configure(TIMESERIES_POSTGRES_CONFIG)
        .attach()
        .$leyyo.isEager();
    };
    assert.equal(isEagerWith({}), false);
    assert.equal(isEagerWith({ TIMESERIES_POSTGRES_EAGER: 'true' }), true);
    assert.equal(isEagerWith({ SQL_POSTGRES_EAGER: 'true' }), true);
    assert.equal(
      isEagerWith({ SQL_POSTGRES_EAGER: 'true', TIMESERIES_POSTGRES_EAGER: 'false' }),
      false,
    );
    assert.equal(
      isEagerWith({ TIMESERIES_POSTGRES_EAGER: 'false', TIMESERIES_EAGER: 'true' }),
      true,
    );
    timeseries.$testReset();
    config.$testReset();
    // When a connection opens is no connection parameter: an eager root is shared all the same.
    const eagerRoot: SqlPostgresOptions = { ...SQL, eager: true };
    const root = SqlPostgres.create('app').configure(eagerRoot).attach();
    const opened = vi.spyOn(root, 'connect').mockResolvedValue();
    const shared = TimeseriesPostgres.create('shared').configure(SQL).attach();
    vi.spyOn(root, 'native', 'get').mockReturnValue({} as SqlPostgres['native']);
    await shared.connect();
    assert.equal(opened.mock.calls.length, 1);
    assert.ok(shared.database === root);
  });

  test('[timeseries-t109] a duplicate key and a failed integrity rule are TimeseriesQueryError', () => {
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    openOn(db);
    // unique_violation, not_null_violation, foreign_key_violation, check_violation
    for (const code of ['23505', '23502', '23503', '23514']) {
      assert.ok(db.mapError(pgError(code)) instanceof TimeseriesQueryError);
    }
  });

  test('[timeseries-t110] a busy server or pool is a quota or a timeout, never a broken connection', () => {
    const db = TimeseriesPostgres.create().configure(SQL).attach();
    const pgError = (code: string): Error => Object.assign(new Error('pg failed'), { code });
    openOn(db);
    // too_many_connections, configuration_limit_exceeded
    assert.ok(db.mapError(pgError('53300')) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(pgError('53400')) instanceof TimeseriesQuotaError);
    // disk_full, out_of_memory: a failure of the database, the connection stays up
    for (const code of ['53100', '53200']) {
      const error = db.mapError(pgError(code));
      assert.ok(error instanceof TimeseriesDatabaseError, code);
    }
    // serialization_failure; no free client of the pool in time
    assert.ok(db.mapError(pgError('40001')) instanceof TimeseriesTimeoutError);
    assert.ok(
      db.mapError(new Error('timeout exceeded when trying to connect')) instanceof
        TimeseriesTimeoutError,
    );
  });
});

describe('sealed fields', () => {
  test('[timeseries-t111] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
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

describe.skipIf(server === undefined)('row limit', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-postgres',
    target: 'TimescaleDB on PostgreSQL 17 (timescale/timescaledb:latest-pg17)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
    sqls.$testReset();
  });

  test('[timeseries-t112] a query and a range of more rows than maxRows stop with TimeseriesTooManyRowsError; the pool goes on', async () => {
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
  test('[timeseries-t113] a statement longer than timeoutMs fails with TimeseriesTimeoutError and the server cancels it; the pool keeps its own statement_timeout', async () => {
    const db = TimeseriesPostgres.create('statement-limit')
      .configure({ ...(server ?? SQL), timeoutMs: 500 })
      .attach();
    await db.connect();
    const tag = `sleep_${String(Date.now())}`;
    const text = `SELECT pg_sleep(5) AS ${tag}`;
    try {
      const startedAt = Date.now();
      const error = await testTool.rejectionOf(db.query(text));
      assert.ok(error instanceof TimeseriesTimeoutError);
      testMatch.like(error.params, { connection: 'statement-limit', op: 'query' });
      assert.ok(Date.now() - startedAt < 2_000);
      // The server stopped the statement: nothing runs it shortly after the call gave up.
      let running = 1;
      for (let attempt = 0; attempt < 20 && running > 0; attempt++) {
        const found = await db.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM pg_stat_activity WHERE query = $1',
          [text],
        );
        running = found.rows[0]?.count ?? 0;
        if (running > 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      assert.equal(running, 0);
      // The connection is usable at once, and a pooled client is back on the pool's limit.
      assert.equal((await db.query('SELECT 1 AS x')).rows.length, 1);
      const shown = await db.native.query<{ statement_timeout: string }>('SHOW statement_timeout');
      assert.equal(shown.rows[0]?.statement_timeout, '5min');
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(server === undefined)('a server that falls silent', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-postgres',
    target: 'TimescaleDB on PostgreSQL 17 (timescale/timescaledb:latest-pg17)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
    sqls.$testReset();
  });

  test('[timeseries-t237] a call it never answers gives its place of the pool back shortly after its limit', async () => {
    const pairs: { readonly client: Socket; readonly upstream: Socket }[] = [];
    const proxy = createServer((client) => {
      const upstream = connect(server?.port ?? 5432, server?.host);
      pairs.push({ client, upstream });
      client.on('error', () => undefined).on('close', () => upstream.destroy());
      upstream.on('error', () => undefined).on('close', () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const db = TimeseriesPostgres.create('silent')
      .configure({
        ...(server ?? SQL),
        host: '127.0.0.1',
        port: (proxy.address() as AddressInfo).port,
        pool: { max: 1 },
        timeoutMs: 1000,
      })
      .attach();
    try {
      await db.connect();
      for (const { client, upstream } of pairs) {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.resume();
        upstream.resume();
      }
      await assert.rejects(db.query('SELECT 1 AS x'), TimeseriesTimeoutError);
      await testTool.settle(5200);
      assert.equal((await db.query('SELECT 1 AS x')).rows.length, 1);
    } finally {
      await db.close();
      proxy.close();
      for (const { client } of pairs) {
        client.destroy();
      }
    }
  }, 15_000);
});

describe.skipIf(server === undefined)('retention and downsampling', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-postgres',
    target: 'TimescaleDB on PostgreSQL 17 (timescale/timescaledb:latest-pg17)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  /** An open connection to the server of the tests and whether it has TimescaleDB. */
  async function open(): Promise<{ db: TimeseriesPostgres; hasTimescale: boolean }> {
    const db = TimeseriesPostgres.create()
      .configure(server ?? SQL)
      .attach();
    await db.connect();
    const found = await db.query("SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'");
    return { db, hasTimescale: found.rows.length > 0 };
  }

  test('[timeseries-t200] TimescaleDB: a retention policy, a continuous aggregate whose refresh window follows the retention; plain PostgreSQL refuses both', async () => {
    const { db, hasTimescale } = await open();
    const m = `policy_${String(Date.now())}`;
    const into = `${m}_1h`;
    const rule = {
      measurement: m,
      into,
      fields: ['usage'],
      fn: 'avg',
      everyMs: HOUR,
      tags: ['host'],
      keepMs: 365 * DAY,
    } as const;
    try {
      await db.query(`CREATE TABLE ${m} (time timestamptz NOT NULL, host text, usage float8)`);
      if (!hasTimescale) {
        const codes: string[] = [];
        for (const call of [
          () => db.$leyyo.retain({ measurement: m, keepMs: DAY }),
          () => db.$leyyo.downsample(rule),
        ]) {
          const e = await testTool.rejectionOf(call());
          assert.ok(e instanceof DeveloperError);
          codes.push(e.code);
        }
        testMatch.same(codes, [
          'leyyo.timeseries.no-retention',
          'leyyo.timeseries.no-downsampling',
        ]);
        return;
      }
      await db.query(`SELECT create_hypertable('${m}', 'time')`);
      const jobs = async (): Promise<Record<string, unknown>[]> =>
        (
          await db.query(
            `SELECT hypertable_name AS "table", proc_name AS "proc",
              (extract(epoch FROM (config->>'drop_after')::interval) * 1000)::bigint::text AS "dropMs",
              (extract(epoch FROM (config->>'start_offset')::interval) * 1000)::bigint::text AS "startMs"
            FROM timescaledb_information.jobs
            WHERE hypertable_name IN ($1, $2) ORDER BY hypertable_name, proc_name`,
            [m, into],
          )
        ).rows;
      await db.$leyyo.downsample(rule);
      testMatch.same(await jobs(), [
        { table: into, proc: 'policy_refresh_continuous_aggregate', dropMs: null, startMs: null },
        { table: into, proc: 'policy_retention', dropMs: String(365 * DAY), startMs: null },
      ]);
      await db.$leyyo.retain({ measurement: m, keepMs: 30 * DAY });
      // The aggregate refreshes no further back than the retention less one bucket.
      testMatch.same(await jobs(), [
        { table: m, proc: 'policy_retention', dropMs: String(30 * DAY), startMs: null },
        {
          table: into,
          proc: 'policy_refresh_continuous_aggregate',
          dropMs: null,
          startMs: String(30 * DAY - HOUR),
        },
        { table: into, proc: 'policy_retention', dropMs: String(365 * DAY), startMs: null },
      ]);
      // A retention shorter than four buckets would refresh over dropped points.
      const short = await testTool.rejectionOf(
        db.$leyyo.retain({ measurement: m, keepMs: 3 * HOUR }),
      );
      assert.ok(short instanceof DeveloperError);
      assert.equal(short.code, 'leyyo.timeseries.invalid-policy');
      const now = Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR;
      await db.write(
        [10, 20, 30].map((usage, index) => ({
          measurement: m,
          tags: { host: 'a' },
          fields: { usage },
          time: new Date(now + index * 60_000),
        })),
      );
      await db.$leyyo.downsample(rule);
      await db.query(`CALL refresh_continuous_aggregate('${into}', NULL, NULL)`);
      const [series] = await db.range({
        measurement: into,
        field: 'usage',
        from: new Date(now),
        to: new Date(now + HOUR),
      });
      testMatch.same(
        series?.points.map((p) => [p.time.getTime(), p.value]),
        [[now, 20]],
      );
      await db.$leyyo.retain({ measurement: m, keepMs: 0 });
      assert.equal((await jobs()).filter((j) => j['table'] === m).length, 0);
    } finally {
      await db.query(`DROP MATERIALIZED VIEW IF EXISTS ${into}`).catch(() => undefined);
      await db.query(`DROP TABLE IF EXISTS ${m}`).catch(() => undefined);
      await db.close();
    }
  });

  test('[timeseries-t201] no measurement and tags: all are refused with a developer error', async () => {
    const { db } = await open();
    const codes: string[] = [];
    for (const call of [
      () => db.$leyyo.retain({ keepMs: DAY }),
      () =>
        db.$leyyo.downsample({
          measurement: 'cpu',
          into: 'cpu_1h',
          fields: ['usage'],
          fn: 'avg',
          everyMs: HOUR,
          tags: 'all',
        }),
    ]) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof DeveloperError);
      codes.push(e.code);
    }
    testMatch.same(codes, [
      'leyyo.timeseries.retention-scope',
      'leyyo.timeseries.downsampling-tags',
    ]);
    await db.close();
  });
});

describe('an open its caller gave up', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    timeseries.$testReset();
  });

  test('[timeseries-t248] a pool that opens late is closed itself and leaves the live one alone', async () => {
    const gate = Promise.withResolvers<undefined>();
    const opened: SqlPostgres[] = [];
    const closed: SqlPostgres[] = [];
    vi.spyOn(SqlPostgres.prototype, 'connect').mockImplementation(async function (
      this: SqlPostgres,
    ) {
      opened.push(this);
      if (opened.length === 1) {
        await gate.promise;
      }
    });
    vi.spyOn(SqlPostgres.prototype, 'close').mockImplementation(function (this: SqlPostgres) {
      closed.push(this);
      return Promise.resolve();
    });
    const pools = new Map<unknown, object>();
    vi.spyOn(SqlPostgres.prototype, 'native', 'get').mockImplementation(function (
      this: SqlPostgres,
    ) {
      const pool = pools.get(this) ?? {};
      pools.set(this, pool);
      return pool as SqlPostgres['native'];
    });
    const db = TimeseriesPostgres.create('late').configure(SQL).attach();
    const controller = new AbortController();
    const first = db.connect(controller.signal);
    await testTool.settle(5);
    controller.abort();
    await assert.rejects(first, TimeseriesUnavailableError);
    await db.connect();
    // Compared without assert.equal: the difference of two connections is too much to print.
    assert.ok(db.database === opened[1]);
    gate.resolve(undefined);
    await testTool.settle(5);
    assert.ok(db.database === opened[1]);
    assert.deepEqual(
      closed.map((d) => opened.indexOf(d)),
      [0],
    );
    await db.close();
    assert.deepEqual(
      closed.map((d) => opened.indexOf(d)),
      [0, 1],
    );
    assert.equal(db.database, undefined);
  });
});
