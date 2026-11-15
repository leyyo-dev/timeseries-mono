import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { cache } from '@leyyo/cache';
import { CacheRedis, SocketClosedUnexpectedlyError } from '@leyyo/cache-redis';
import {
  timeseries,
  TimeseriesAuthenticationError,
  type TimeseriesBase,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import {
  TIMESERIES_REDIS_CONFIG,
  TimeseriesRedis,
  TimeseriesRedisConfig,
} from '@leyyo/timeseries-redis';

// Runs against a real server with RedisTimeSeries (Redis 8) when TIMESERIES_REDIS_URL is set
// (redis://user:password@host:port); skipped otherwise.
const env = testTool.envOf('TIMESERIES_REDIS');
const url = env['url'];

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
    expect(db.mapError(new SocketClosedUnexpectedlyError())).toBeInstanceOf(
      TimeseriesUnavailableError,
    );
    // node-redis's command timeout keeps the name `Error`; only its class tells it.
    const timedOut = Object.defineProperty(new Error('timed out'), 'constructor', {
      value: { name: 'TimeoutError' },
    });
    expect(db.mapError(timedOut)).toBeInstanceOf(TimeseriesTimeoutError);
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

  it('[3.1.6] a shared cache connection set up as a cluster stops connect', async () => {
    CacheRedis.create('cluster').configure({ url: 'redis://127.0.0.1:1' }).cluster().attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await expect(db.connect()).rejects.toMatchObject({
      code: 'leyyo.cache.redis.not-single-server',
      params: { area: 'timeseries', topology: 'cluster', cache: 'cluster' },
    });
  });

  it('[3.1.7] a shared cache connection set up behind a proxy stops connect', async () => {
    CacheRedis.create('proxy').configure({ url: 'redis://127.0.0.1:1' }).proxy().attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await expect(db.connect()).rejects.toMatchObject({
      code: 'leyyo.cache.redis.not-single-server',
      params: { area: 'timeseries', topology: 'proxy', cache: 'proxy' },
    });
  });

  it('[3.1.8] escapes the separators of a key, so two series never share one', () => {
    const one = TimeseriesRedis.keyOf('cpu', 'value', { a: 'x:b=y' });
    const two = TimeseriesRedis.keyOf('cpu', 'value', { a: 'x', b: 'y' });
    expect(one).not.toBe(two);
    expect(one).toBe('cpu:value:a=x\\:b\\=y');
    expect(TimeseriesRedis.keyOf('a:b', 'c')).not.toBe(TimeseriesRedis.keyOf('a', 'b:c'));
    expect(TimeseriesRedis.keyOf('a\\', 'b')).toBe('a\\\\:b');
  });

  it('[3.1.9] refuses filter values that would change TS.MRANGE', () => {
    const from = new Date(Date.UTC(2026, 0, 1));
    const to = new Date(Date.UTC(2026, 0, 2));
    const range = { measurement: 'cpu', field: 'value', from, to };
    expect(TimeseriesRedis.filterOf({ ...range, where: { tenant: 'acme-1' } })).toEqual([
      '__measurement=cpu',
      '__field=value',
      'tenant=acme-1',
    ]);
    const wrong = [
      { ...range, where: { tenant: '(a,b,c)' } },
      { ...range, where: { tenant: '' } },
      { ...range, where: { tenant: 'a b' } },
      { ...range, where: { tenant: 'a\nb' } },
      { ...range, where: { tenant: '!x' } },
      { ...range, measurement: 'cpu,x' },
      { ...range, field: 'v=1' },
    ];
    for (const r of wrong) {
      let code: string | undefined;
      try {
        TimeseriesRedis.filterOf(r);
      } catch (e) {
        code = (e as DeveloperError).code;
      }
      expect(code).toBe('leyyo.timeseries.redis.filter-value');
    }
  });
});

// Run against the local my-redis-cluster and my-twemproxy when their URLs are set
// (CACHE_REDIS_CLUSTER_URL, CACHE_REDIS_PROXY_URL); skipped otherwise.
const cacheEnv = testTool.envOf('CACHE_REDIS');
const clusterUrl = cacheEnv['clusterUrl'];
const proxyUrl = cacheEnv['proxyUrl'];

describe('[3.2] servers that are not a single one', () => {
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
  });

  it.skipIf(clusterUrl === undefined)('[3.2.1] a Redis Cluster stops connect', async () => {
    const db = TimeseriesRedis.create()
      .configure({ url: clusterUrl ?? '' })
      .attach();
    await expect(db.connect()).rejects.toMatchObject({
      code: 'leyyo.cache.redis.not-single-server',
      params: { area: 'timeseries', topology: 'cluster' },
    });
  });

  it.skipIf(proxyUrl === undefined)('[3.2.2] a proxy stops connect', async () => {
    const db = TimeseriesRedis.create()
      .configure({ url: proxyUrl ?? '' })
      .attach();
    await expect(db.connect()).rejects.toMatchObject({
      code: 'leyyo.cache.redis.not-single-server',
      params: { area: 'timeseries', topology: 'proxy' },
    });
  });

  it.skipIf(clusterUrl === undefined)(
    '[3.2.3] a shared cache connection on a cluster node, set up without .cluster(), fails its own open and stops connect',
    async () => {
      const root = CacheRedis.create('plain')
        .configure({ url: clusterUrl ?? '' })
        .attach();
      const db = TimeseriesRedis.create()
        .configure({ url: clusterUrl ?? '' })
        .attach();
      try {
        await expect(db.connect()).rejects.toMatchObject({
          code: 'leyyo.cache.redis.wrong-topology',
          params: { cache: 'plain', server: 'cluster' },
        });
        // The shared connection found out itself, before it opened.
        expect(root.isConnected).toBe(false);
      } finally {
        await root.close();
      }
    },
  );
});

describe('[3.3] sealed fields', () => {
  it('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesRedisConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(expect.arrayContaining(['prefix', 'url']));
    expect(sealed.filter((f) => ['maxBatchPoints'].includes(f ?? ''))).toEqual([]);
  });
});

describe('[3.4] network codes', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.4.1] a name lookup that fails for now (EAI_AGAIN) is a broken connection; ERR_* is not', () => {
    const db = TimeseriesRedis.create('codes').configure({ url: 'redis://127.0.0.1:1' }).attach();
    const withCode = (code: string): Error => Object.assign(new Error(code), { code });
    expect(db.mapError(withCode('EAI_AGAIN'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(withCode('ENETUNREACH'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(withCode('ERR_INVALID_ARG_TYPE'))).not.toBeInstanceOf(
      TimeseriesUnavailableError,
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

describe.skipIf(url === undefined)('[3.5] row limit', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.5.1] a range of more rows than maxRows is TimeseriesTooManyRowsError', async () => {
    const db = TimeseriesRedis.create('rows')
      .configure({ url: url ?? '', maxRows: 3 })
      .attach();
    await db.connect();
    const m = `rows-${String(Date.now())}`;
    try {
      await db.write(fivePoints(m));
      const error = await testTool.rejectionOf(
        db.range({
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      expect(error).toBeInstanceOf(TimeseriesTooManyRowsError);
      expect((error as TimeseriesTooManyRowsError).params).toMatchObject({
        op: 'range',
        maxRows: 3,
      });
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  });
});
