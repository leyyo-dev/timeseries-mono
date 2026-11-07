import { afterEach, describe, expect, it } from 'vitest';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { QuestTimeseries, type QuestOptions } from '@leyyo/timeseries-quest';

// Runs against a real server when QUESTDB_URL is set
// (http://user:password@host:9000?pgPort=8812, the HTTP API and the PostgreSQL port); skipped
// otherwise.
const url = process.env['QUESTDB_URL'];

/** The options of `.questdb(...)` from a URL. */
function optionsOf(value: string): QuestOptions {
  const parsed = new URL(value);
  const pgPort = parsed.searchParams.get('pgPort');
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { httpPort: Number(parsed.port) }),
    ...(pgPort === null ? {} : { pgPort: Number(pgPort) }),
    ...(parsed.username === '' ? {} : { user: decodeURIComponent(parsed.username) }),
    ...(parsed.password === '' ? {} : { password: decodeURIComponent(parsed.password) }),
  };
}

describe.skipIf(url === undefined)('[2] QuestDB server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      const setup = QuestTimeseries.create(name).questdb(optionsOf(url ?? ''));
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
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
    const db = QuestTimeseries.create().questdb({ host: 'localhost' }).attach();
    const http = (status: number): Error =>
      new Error(`HTTP request failed, statusCode=${String(status)}, error=x`);
    expect(db.mapError(http(400))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(http(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(http(503))).toBeInstanceOf(TimeseriesUnavailableError);
    const pgError = (code: string, message = 'x'): Error =>
      Object.assign(new Error(message), { code });
    expect(db.mapError(pgError('28P01'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(pgError('42601'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(pgError('ECONNREFUSED'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(pgError('00000', 'table does not exist [table=x]'))).toBeInstanceOf(
      TimeseriesQueryError,
    );
    expect(db.mapError(new Error('boom'))).toBeInstanceOf(TimeseriesDatabaseError);
  });

  it('[3.1.2] a server that cannot be reached stops connect', async () => {
    const db = QuestTimeseries.create()
      .questdb({ host: '127.0.0.1', httpPort: 1, pgPort: 1 })
      .attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
