import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource } from '@leyyo/core';
import { cache } from '@leyyo/cache';
import { CacheRedis } from '@leyyo/cache-redis';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  timeseries,
  type TimeseriesBase,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { TIMESERIES_REDIS_CONFIG, TimeseriesRedis } from '@leyyo/timeseries-redis';

// Runs against a real server with RedisTimeSeries (Redis 8) when TIMESERIES_REDIS_URL is set
// (redis://user:password@host:port); skipped otherwise.
const url = process.env['TIMESERIES_REDIS_URL'];

/** The Redis client of a connection. */
const clientOf = (db: TimeseriesBase): TimeseriesRedis['native'] => (db as TimeseriesRedis).native;

describe.skipIf(url === undefined)('[2] Redis server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesRedis.create(name)
        .configure({ url: url ?? '', ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach();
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
    cache.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.1.1] a key is the measurement, the field and the tags in name order', () => {
    expect(TimeseriesRedis.keyOf('cpu', 'value', { region: 'eu', host: 'a' })).toBe(
      'cpu:value:host=a:region=eu',
    );
    expect(TimeseriesRedis.keyOf('cpu', 'value')).toBe('cpu:value');
  });

  it('[3.1.2] maps replies of the server and broken connections', () => {
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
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
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    expect(db.hasQuery).toBe(false);
    await expect(db.query('TS.RANGE')).rejects.toThrow(DeveloperError);
  });

  it('[3.1.4] the config falls back to CACHE_REDIS_*, except the secret URL', () => {
    vi.stubEnv('CACHE_REDIS_URL', 'redis://not-read:6379');
    vi.stubEnv('CACHE_REDIS_PREFIX', 'svc');
    vi.stubEnv('TIMESERIES_REDIS_URL', 'redis://metrics:6379');
    vi.stubEnv('TIMESERIES_REDIS_MAX_BATCH_POINTS', '100');
    const db = TimeseriesRedis.create().configure(TIMESERIES_REDIS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(db.$leyyo.options()).toMatchObject({
      url: 'redis://metrics:6379',
      prefix: 'svc',
      maxBatchPoints: 100,
    });
  });

  it('[3.1.5] several matching cache connections stop connect', async () => {
    CacheRedis.create('one').configure({ url: 'redis://127.0.0.1:1' }).attach();
    CacheRedis.create('two').configure({ url: 'redis://127.0.0.1:1' }).attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await expect(db.connect()).rejects.toMatchObject({ code: 'leyyo.timeseries.ambiguous-share' });
  });
});
