import { afterEach, describe, expect, it, vi } from 'vitest';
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
  TimeseriesQuest,
  TimeseriesQuestConfig,
  type TimeseriesQuestOptions,
} from '@leyyo/timeseries-quest';
import { registry, Sealed } from '@leyyo/core';
import { pg } from '@leyyo/sql-postgres';
import { testTool } from '@leyyo/core/testing';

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

describe.skipIf(host === undefined)('[2] QuestDB server', () => {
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

describe('[3.1] error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.1.1] maps HTTP statuses of the sender, SQLSTATEs and socket errors', () => {
    const db = TimeseriesQuest.create().configure({ host: 'localhost' }).attach();
    const http = (status: number): Error =>
      new Error(`HTTP request failed, statusCode=${String(status)}, error=x`);
    expect(db.mapError(http(400))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(http(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(http(503))).toBeInstanceOf(TimeseriesUnavailableError);
    const pgError = (code: string, message = 'x'): Error =>
      Object.assign(new Error(message), { code });
    expect(db.mapError(pgError('28P01'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(pgError('42601'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(pgError('57014'))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(http(504))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(pgError('ECONNREFUSED'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(pgError('00000', 'table does not exist [table=x]'))).toBeInstanceOf(
      TimeseriesQueryError,
    );
    expect(db.mapError(new Error('boom'))).toBeInstanceOf(TimeseriesDatabaseError);
  });

  it('[3.1.2] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesQuest.create()
      .configure({ host: '127.0.0.1', httpPort: 1, pgPort: 1 })
      .attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.3] a query or a wait for the pool that runs out of time is TimeseriesTimeoutError; EAI_AGAIN is a broken connection', () => {
    const db = TimeseriesQuest.create('timeouts').configure({ host: 'localhost' }).attach();
    expect(db.mapError(new Error('Query read timeout'))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(new Error('timeout exceeded when trying to connect'))).toBeInstanceOf(
      TimeseriesTimeoutError,
    );
    const lookup = Object.assign(new Error('getaddrinfo EAI_AGAIN quest'), { code: 'EAI_AGAIN' });
    expect(db.mapError(lookup)).toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[3.1.4] the pool waits 10 s for a connection and 60 s for a query; .native(...) changes them', async () => {
    // The first query of open, on a pool that cannot hand out a client in time.
    const query = vi
      .spyOn(pg.Pool.prototype, 'query')
      .mockRejectedValue(new Error('timeout exceeded when trying to connect'));
    try {
      const db = TimeseriesQuest.create('defaults').configure({ host: '127.0.0.1' }).attach();
      // At connect a timeout is a server that cannot be reached.
      await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
      const tuned = TimeseriesQuest.create('tuned')
        .configure({ host: '127.0.0.1' })
        .native({ pg: { connectionTimeoutMillis: 500, query_timeout: 1000 } })
        .attach();
      await expect(tuned.connect()).rejects.toThrow(TimeseriesUnavailableError);
      const options = query.mock.contexts.map((c) => (c as { options: pg.PoolConfig }).options);
      expect(options.map((o) => [o.connectionTimeoutMillis, o.query_timeout])).toEqual([
        [10_000, 60_000],
        [500, 1000],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('[3.2] sealed fields', () => {
  it('[3.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesQuestConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['host', 'httpPort', 'password', 'pgPort', 'ssl', 'user']);
  });
});

describe.skipIf(host === undefined)('[3.3] broken connections', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.3.1] a client of the pool whose connection drops while checked out never stops the process', async () => {
    const db = TimeseriesQuest.create('broken').configure(server).attach();
    await db.connect();
    try {
      const client = await db.native.pool.connect();
      // The socket closes under the client, as when the server restarts.
      (
        client as unknown as { connection: { stream: { destroy(): void } } }
      ).connection.stream.destroy();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(client.query('SELECT 1')).rejects.toBeDefined();
      client.release(true);
      await expect(db.query('SELECT 1')).resolves.toBeDefined();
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

describe.skipIf(host === undefined)('[3.4] row limit', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.4.1] a query of more rows than maxRows stops while reading; the pool goes on', async () => {
    const db = TimeseriesQuest.create('rows')
      .configure({ ...server, maxRows: 10 })
      .attach();
    await db.connect();
    try {
      const error = await testTool.rejectionOf(db.query('SELECT x FROM long_sequence(5000000)'));
      expect(error).toBeInstanceOf(TimeseriesTooManyRowsError);
      expect((error as TimeseriesTooManyRowsError).params).toMatchObject({
        op: 'query',
        maxRows: 10,
      });
      expect((await db.query('SELECT x FROM long_sequence(10)')).rows).toHaveLength(10);
    } finally {
      await db.close();
    }
  });

  it('[3.4.2] a range of more rows than maxRows is TimeseriesTooManyRowsError', async () => {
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
      expect(error).toBeInstanceOf(TimeseriesTooManyRowsError);
      const one = await db.range({
        ...{
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        },
        aggregate: { fn: 'avg', everyMs: 60_000 },
      });
      expect(one[0]?.points).toHaveLength(1);
    } finally {
      await db.query(`DROP TABLE IF EXISTS ${m}`).catch(() => undefined);
      await db.close();
    }
  });
});
