import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  timeseries,
  type TimeseriesDatabase,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { RedisTimeseries } from '@leyyo/timeseries-redis';

// Runs against a real server with RedisTimeSeries (Redis 8) when REDIS_URL is set
// (redis://host:port); skipped otherwise.
const url = process.env['REDIS_URL'];

/** The Redis client of a connection. */
const clientOf = (db: TimeseriesDatabase): RedisTimeseries['native'] =>
  (db as RedisTimeseries).native;

describe.skipIf(url === undefined)('[2] Redis server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      const setup = RedisTimeseries.create(name).redis({ url: url ?? '' });
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
    },
    drop: async (db, m) => {
      const keys = await clientOf(db).keys(`${m}:*`);
      if (keys.length > 0) {
        await clientOf(db).del(keys);
      }
    },
    read: async (db, m) => {
      const series = await clientOf(db).ts.mRangeWithLabels('-', '+', `__measurement=${m}`);
      return Object.values(series)
        .flatMap((s) =>
          s.samples.map((i) => ({
            time: i.timestamp,
            host: String(s.labels['host']),
            value: i.value,
          })),
        )
        .sort((a, b) => a.time - b.time);
    },
  });
});

describe('[3.1] keys and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.1.1] a key is the measurement, the field and the tags in name order', () => {
    expect(RedisTimeseries.keyOf('cpu', 'value', { region: 'eu', host: 'a' })).toBe(
      'cpu:value:host=a:region=eu',
    );
    expect(RedisTimeseries.keyOf('cpu', 'value')).toBe('cpu:value');
  });

  it('[3.1.2] maps replies of the server and broken connections', () => {
    const db = RedisTimeseries.create().redis({ url: 'redis://127.0.0.1:1' }).attach();
    expect(db.mapError(new Error('WRONGPASS invalid username-password pair'))).toBeInstanceOf(
      TimeseriesAuthenticationError,
    );
    expect(db.mapError(new Error('TSDB: invalid timestamp'))).toBeInstanceOf(TimeseriesQueryError);
    expect(
      db.mapError(Object.assign(new Error('pipeline'), { replies: [1, new Error('TSDB: x')] })),
    ).toBeInstanceOf(TimeseriesQueryError);
    expect(
      db.mapError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    ).toBeInstanceOf(TimeseriesUnavailableError);
    class SocketClosedUnexpectedlyError extends Error {}
    expect(db.mapError(new SocketClosedUnexpectedlyError())).toBeInstanceOf(
      TimeseriesUnavailableError,
    );
    expect(db.mapError(new Error('boom'))).toBeInstanceOf(TimeseriesDatabaseError);
  });

  it('[3.1.3] has no text queries', async () => {
    const db = RedisTimeseries.create().redis({ url: 'redis://127.0.0.1:1' }).attach();
    expect(db.hasQuery).toBe(false);
    await expect(db.query('TS.RANGE')).rejects.toThrow(DeveloperError);
  });
});
