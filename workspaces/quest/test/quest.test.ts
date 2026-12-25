import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
  TimeseriesQuest,
  TimeseriesQuestConfig,
  type TimeseriesQuestOptions,
} from '@leyyo/timeseries-quest';
import { DeveloperError, registry, Sealed } from '@leyyo/core';
import { pg } from '@leyyo/sql-postgres/sdk';
import { testMatch, testTool } from '@leyyo/core/testing';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when TIMESERIES_QUEST_HOST is set (with TIMESERIES_QUEST_HTTP_PORT,
// _PG_PORT, _USER, _PASSWORD as the server needs); skipped otherwise.
const env = testTool.envOf('TIMESERIES_QUEST');
const host = env['host'];
const server: TimeseriesQuestOptions = {
  host: host ?? '',
  ...(env['httpPort'] === undefined ? {} : { httpPort: Number(env['httpPort']) }),
  ...(env['pgPort'] === undefined ? {} : { pgPort: Number(env['pgPort']) }),
  ...(env['user'] === undefined ? {} : { user: env['user'] }),
  ...(env['password'] === undefined ? {} : { password: env['password'] }),
};

describe.skipIf(host === undefined)('QuestDB server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-quest',
    target: 'QuestDB (questdb/questdb:latest)',
    kind: 'container',
  });
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesQuest.create(name)
        .configure({ ...server, ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach();
    },
    drop: async (db, m) => {
      await db.query(`DROP TABLE IF EXISTS ${m}`);
    },
    read: async (db, m) => {
      const result = await db
        .query<{ timestamp: Date; host: string; value: number }>(
          `SELECT timestamp, host, value FROM ${m} ORDER BY timestamp`,
        )
        .catch((e: unknown) => {
          // The table exists once the first point is written.
          if (e instanceof TimeseriesQueryError) {
            return { rows: [] };
          }
          throw e;
        });
      return result.rows.map((r) => ({
        time: r.timestamp.getTime(),
        host: r.host,
        value: r.value,
      }));
    },
    wrongQuery: (m) => `SELECT nope FROM ${m}`,
  });
});

describe('error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t114] maps HTTP statuses of the sender, SQLSTATEs and socket errors', () => {
    const db = TimeseriesQuest.create().configure({ host: 'localhost' }).attach();
    const http = (status: number): Error =>
      new Error(`HTTP request failed, statusCode=${String(status)}, error=x`);
    assert.ok(db.mapError(http(400)) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(http(401)) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(http(503)) instanceof TimeseriesQuotaError);
    const pgError = (code: string, message = 'x'): Error =>
      Object.assign(new Error(message), { code });
    assert.ok(db.mapError(pgError('28P01')) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(pgError('42601')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(pgError('57014')) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(http(504)) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(pgError('ECONNREFUSED')) instanceof TimeseriesUnavailableError);
    assert.ok(
      db.mapError(pgError('00000', 'table does not exist [table=x]')) instanceof
        TimeseriesQueryError,
    );
    assert.ok(db.mapError(new Error('boom')) instanceof TimeseriesDatabaseError);
  });

  test('[timeseries-t115] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesQuest.create()
      .configure({ host: '127.0.0.1', httpPort: 1, pgPort: 1 })
      .attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[timeseries-t116] a query or a wait for the pool that runs out of time is TimeseriesTimeoutError; EAI_AGAIN is a broken connection', () => {
    const db = TimeseriesQuest.create('timeouts').configure({ host: 'localhost' }).attach();
    assert.ok(db.mapError(new Error('Query read timeout')) instanceof TimeseriesTimeoutError);
    assert.ok(
      db.mapError(new Error('timeout exceeded when trying to connect')) instanceof
        TimeseriesTimeoutError,
    );
    const lookup = Object.assign(new Error('getaddrinfo EAI_AGAIN quest'), { code: 'EAI_AGAIN' });
    assert.ok(db.mapError(lookup) instanceof TimeseriesUnavailableError);
  });

  test('[timeseries-t117] the pool waits 10 s for a connection and 60 s for a query; .native(...) changes them', async () => {
    // The first query of open, on a pool that cannot hand out a client in time.
    const query = vi
      .spyOn(pg.Pool.prototype, 'query')
      .mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    try {
      const db = TimeseriesQuest.create('defaults').configure({ host: '127.0.0.1' }).attach();
      // At connect a timeout is a server that cannot be reached.
      await assert.rejects(db.connect(), TimeseriesUnavailableError);
      const tuned = TimeseriesQuest.create('tuned')
        .configure({ host: '127.0.0.1' })
        .native({ pg: { connectionTimeoutMillis: 500, query_timeout: 1000 } })
        .attach();
      await assert.rejects(tuned.connect(), TimeseriesUnavailableError);
      const options = query.mock.contexts.map((c) => (c as { options: pg.PoolConfig }).options);
      testMatch.same(
        options.map((o) => [o.connectionTimeoutMillis, o.query_timeout]),
        [
          [10_000, 60_000],
          [500, 1000],
        ],
      );
      // A silent peer of an idle connection is noticed by TCP keepalive.
      assert.deepEqual(
        options.map((o) => [o.keepAlive, o.keepAliveInitialDelayMillis]),
        [
          [true, 10_000],
          [true, 10_000],
        ],
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('[timeseries-t118] a server that answers with an error, or a call that runs out of time, is never unavailable', () => {
    const db = TimeseriesQuest.create('answers').configure({ host: 'localhost' }).attach();
    const http = (status: number): Error =>
      new Error(`HTTP request failed, statusCode=${String(status)}, error=x`);
    // Busy or throttled: a quota, the connection stays up (dsr.10.2).
    assert.ok(db.mapError(http(429)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(http(503)) instanceof TimeseriesQuotaError);
    // The sender's own time limit.
    assert.ok(db.mapError(http(524)) instanceof TimeseriesTimeoutError);
    assert.ok(
      db.mapError(new Error('HTTP request timeout, no response from server in time')) instanceof
        TimeseriesTimeoutError,
    );
    // Any other failure of a server that answered (dsr.10.1).
    for (const status of [500, 502]) {
      const error = db.mapError(http(status));
      assert.ok(error instanceof TimeseriesDatabaseError, String(status));
    }
    // A connection that broke stays unavailable.
    assert.ok(
      db.mapError(new Error('Connection terminated due to connection timeout')) instanceof
        TimeseriesUnavailableError,
    );
    assert.ok(db.mapError(new Error('socket hang up')) instanceof TimeseriesUnavailableError);
  });

  test('[timeseries-t119] the waits of the pool stay within timeoutMs, so a query the call gave up on ends with it; 0 keeps them', async () => {
    const query = vi
      .spyOn(pg.Pool.prototype, 'query')
      .mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    try {
      for (const [name, timeoutMs] of [
        ['short', 5_000],
        ['middle', 20_000],
        ['off', 0],
      ] as const) {
        const db = TimeseriesQuest.create(name)
          .configure({ host: '127.0.0.1', timeoutMs })
          .attach();
        await assert.rejects(db.connect(), TimeseriesUnavailableError);
      }
      const options = query.mock.contexts.map((c) => (c as { options: pg.PoolConfig }).options);
      testMatch.same(
        options.map((o) => [o.connectionTimeoutMillis, o.query_timeout]),
        [
          [5_000, 5_000],
          [10_000, 20_000],
          [10_000, 60_000],
        ],
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('[timeseries-t120] a socket error in the cause of a failed request is a broken connection', () => {
    const db = TimeseriesQuest.create('cause').configure({ host: 'localhost' }).attach();
    const cause = Object.assign(new Error('connect'), { code: 'ECONNRESET' });
    assert.ok(
      db.mapError(new Error('request failed', { cause })) instanceof TimeseriesUnavailableError,
    );
  });
});

describe('sealed fields', () => {
  test('[timeseries-t121] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesQuestConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['host', 'httpPort', 'insecure', 'password', 'pgPort', 'ssl', 'user']);
  });
});

describe.skipIf(host === undefined)('broken connections', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-quest',
    target: 'QuestDB (questdb/questdb:latest)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t122] a client of the pool whose connection drops while checked out never stops the process', async () => {
    const db = TimeseriesQuest.create('broken').configure(server).attach();
    await db.connect();
    try {
      const client = await db.native.pool.connect();
      // The socket closes under the client, as when the server restarts.
      (
        client as unknown as { connection: { stream: { destroy(): void } } }
      ).connection.stream.destroy();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await assert.rejects(client.query('SELECT 1'));
      client.release(true);
      assert.notEqual(await db.query('SELECT 1'), undefined);
    } finally {
      await db.close();
    }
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

describe.skipIf(host === undefined)('row limit', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-quest',
    target: 'QuestDB (questdb/questdb:latest)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t123] a query of more rows than maxRows stops while reading; the pool goes on', async () => {
    const db = TimeseriesQuest.create('rows')
      .configure({ ...server, maxRows: 10 })
      .attach();
    await db.connect();
    try {
      const error = await testTool.rejectionOf(db.query('SELECT x FROM long_sequence(5000000)'));
      assert.ok(error instanceof TimeseriesTooManyRowsError);
      testMatch.like(error.params, {
        op: 'query',
        maxRows: 10,
      });
      assert.equal((await db.query('SELECT x FROM long_sequence(10)')).rows.length, 10);
    } finally {
      await db.close();
    }
  });

  test('[timeseries-t124] a range of more rows than maxRows is TimeseriesTooManyRowsError', async () => {
    const db = TimeseriesQuest.create('range-rows')
      .configure({ ...server, maxRows: 3 })
      .attach();
    await db.connect();
    const m = `rows_${String(Date.now())}`;
    try {
      await db.write(fivePoints(m));
      // QuestDB applies its WAL a moment after the write.
      for (let index = 0; index < 50; index++) {
        const count = await db
          .query<{ c: number }>(`SELECT count() c FROM ${m}`)
          .catch(() => undefined);
        if (Number(count?.rows[0]?.c) === 5) {
          break;
        }
        await testTool.settle(100);
      }
      const error = await testTool.rejectionOf(
        db.range({
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      assert.ok(error instanceof TimeseriesTooManyRowsError);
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

describe.skipIf(host === undefined)('retention and downsampling', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-quest',
    target: 'QuestDB (questdb/questdb:latest)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t198] sets the TTL of a table, and a materialized view of buckets that range reads', async () => {
    const db = TimeseriesQuest.create().configure(server).attach();
    await db.connect();
    const m = `policy_${String(Date.now())}`;
    const into = `${m}_1h`;
    try {
      await db.query(
        `CREATE TABLE ${m} (host SYMBOL, usage DOUBLE, timestamp TIMESTAMP) TIMESTAMP(timestamp) PARTITION BY DAY WAL`,
      );
      await db.$leyyo.retain({ measurement: m, keepMs: 2 * 86_400_000 });
      const ttl = async (name: string): Promise<unknown> =>
        (
          await db.query<{ ttlValue: number; ttlUnit: string }>(
            `SELECT ttlValue, ttlUnit FROM tables() WHERE table_name = $1`,
            [name],
          )
        ).rows[0];
      let kept: unknown;
      for (let round = 0; round < 50; round++) {
        kept = await ttl(m);
        if ((kept as { ttlValue?: number } | undefined)?.ttlValue === 2) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      testMatch.like(kept, { ttlValue: 2, ttlUnit: 'DAY' });
      const hour = Date.UTC(2026, 0, 1);
      await db.write(
        [10, 20, 30].map((usage, index) => ({
          measurement: m,
          tags: { host: 'a' },
          fields: { usage },
          time: new Date(hour + index * 60_000),
        })),
      );
      await db.$leyyo.downsample({
        measurement: m,
        into,
        fields: ['usage'],
        fn: 'avg',
        everyMs: 3_600_000,
        tags: ['host'],
        keepMs: 14 * 86_400_000,
      });
      // Running the step again leaves the view as it is.
      await db.$leyyo.downsample({
        measurement: m,
        into,
        fields: ['usage'],
        fn: 'avg',
        everyMs: 3_600_000,
        tags: ['host'],
        keepMs: 14 * 86_400_000,
      });
      let points: readonly { readonly value: number }[] = [];
      for (let round = 0; round < 100 && points.length === 0; round++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const [series] = await db.range({
          measurement: into,
          field: 'usage',
          from: new Date(hour),
          to: new Date(hour + 3_600_000),
        });
        points = series?.points ?? [];
      }
      testMatch.same(
        points.map((p) => p.value),
        [20],
      );
      testMatch.like(await ttl(into), { ttlValue: 2, ttlUnit: 'WEEK' });
    } finally {
      await db.query(`DROP MATERIALIZED VIEW IF EXISTS ${into}`).catch(() => undefined);
      await db.query(`DROP TABLE IF EXISTS ${m}`).catch(() => undefined);
      await db.close();
    }
  });

  test('[timeseries-t199] no measurement, a TTL not in hours and tags: all are refused with a developer error', async () => {
    const db = TimeseriesQuest.create().configure(server).attach();
    await db.connect();
    const rule = {
      measurement: 'cpu',
      into: 'cpu_1h',
      fields: ['usage'],
      fn: 'avg',
      everyMs: 3_600_000,
    } as const;
    const codes: string[] = [];
    for (const call of [
      () => db.$leyyo.retain({ keepMs: 86_400_000 }),
      () => db.$leyyo.retain({ measurement: 'cpu', keepMs: 1_800_000 }),
      () => db.$leyyo.downsample({ ...rule, tags: 'all' }),
      () => db.$leyyo.downsample({ ...rule, tags: [], keepMs: 60_000 }),
    ]) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof DeveloperError);
      codes.push(e.code);
    }
    testMatch.same(codes, [
      'leyyo.timeseries.retention-scope',
      'leyyo.timeseries.invalid-policy',
      'leyyo.timeseries.downsampling-tags',
      'leyyo.timeseries.invalid-policy',
    ]);
    await db.close();
  });
});
