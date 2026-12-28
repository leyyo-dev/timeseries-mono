import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { cache } from '@leyyo/cache';
import { CacheRedis } from '@leyyo/cache-redis';
import { SocketClosedUnexpectedlyError } from '@leyyo/cache-redis/sdk';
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
import { timeseriesSuite } from '@leyyo/timeseries-testing';
import {
  TIMESERIES_REDIS_CONFIG,
  TimeseriesRedis,
  TimeseriesRedisConfig,
} from '@leyyo/timeseries-redis';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server with RedisTimeSeries (Redis 8) when TIMESERIES_REDIS_URL is set
// (redis://user:password@host:port); skipped otherwise.
const env = testTool.envOf('TIMESERIES_REDIS');
const url = env['url'];

/** The Redis client of a connection. */
const clientOf = (db: TimeseriesBase): TimeseriesRedis['native'] => (db as TimeseriesRedis).native;

describe('a server that is away', () => {
  test('[timeseries-t254] a server that cannot be reached stops connect with the error of the area', async () => {
    const db = TimeseriesRedis.create('missing')
      .configure({ url: 'redis://127.0.0.1:1' })
      .native({ socket: { reconnectStrategy: false } })
      .attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(db.isConnected, false);
  });
});

describe.skipIf(url === undefined)('Redis server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-redis',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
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

describe('keys and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[timeseries-t125] a key is the measurement, the field and the tags in name order', () => {
    assert.equal(
      TimeseriesRedis.keyOf('cpu', 'value', { region: 'eu', host: 'a' }),
      'cpu:value:host=a:region=eu',
    );
    assert.equal(TimeseriesRedis.keyOf('cpu', 'value'), 'cpu:value');
  });

  test('[timeseries-t157] a string field is refused with the key of RedisTimeSeries', async () => {
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    const added: number[] = [];
    const native = {
      multi: () => ({
        ts: {
          add: (_key: string, _time: number, value: number) => {
            added.push(value);
          },
        },
        execAsPipeline: () => Promise.resolve([]),
      }),
    };
    // No policies: the hash of the policies is read from the connection, which this test has not.
    (db as unknown as { _policiesOf(): Promise<Map<string, unknown>> })._policiesOf = () =>
      Promise.resolve(new Map<string, unknown>());
    const time = new Date(Date.UTC(2026, 0, 1));
    const append = (fields: Record<string, unknown>): Promise<void> =>
      (
        db as unknown as {
          append(native: unknown, points: readonly unknown[]): Promise<void>;
        }
      ).append(native, [{ measurement: 'm', fields, time }]);
    await append({ value: 1.5, up: true, count: 3n });
    testMatch.same(added, [1.5, 1, 3]);
    await assert.rejects(
      append({ status: 'up' }),
      testMatch.error({
        code: 'leyyo.timeseries.redis.not-a-number',
        message: 'RedisTimeSeries stores only numbers; the string field status cannot be written',
      }),
    );
  });

  test('[timeseries-t126] maps replies of the server and broken connections', () => {
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    assert.ok(
      db.mapError(new Error('WRONGPASS invalid username-password pair')) instanceof
        TimeseriesAuthenticationError,
    );
    assert.ok(db.mapError(new Error('TSDB: invalid timestamp')) instanceof TimeseriesQueryError);
    assert.ok(
      db.mapError(
        Object.assign(new Error('pipeline'), { replies: [1, new Error('TSDB: x')] }),
      ) instanceof TimeseriesQueryError,
    );
    assert.ok(
      db.mapError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) instanceof
        TimeseriesUnavailableError,
    );
    assert.ok(
      db.mapError(new SocketClosedUnexpectedlyError()) instanceof TimeseriesUnavailableError,
    );
    // node-redis's command timeout keeps the name `Error`; only its class tells it.
    const timedOut = Object.defineProperty(new Error('timed out'), 'constructor', {
      value: { name: 'TimeoutError' },
    });
    assert.ok(db.mapError(timedOut) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(new Error('boom')) instanceof TimeseriesDatabaseError);
  });

  test('[timeseries-t127] has no text queries', async () => {
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    assert.equal(db.hasQuery, false);
    await assert.rejects(db.query('TS.RANGE'), DeveloperError);
  });

  test('[timeseries-t128] the config falls back to CACHE_REDIS_*, except the secret URL', () => {
    vi.stubEnv('CACHE_REDIS_URL', 'redis://not-read:6379');
    vi.stubEnv('CACHE_REDIS_PREFIX', 'svc');
    vi.stubEnv('TIMESERIES_REDIS_URL', 'redis://metrics:6379');
    vi.stubEnv('TIMESERIES_REDIS_MAX_BATCH_POINTS', '100');
    const db = TimeseriesRedis.create().configure(TIMESERIES_REDIS_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      url: 'redis://metrics:6379',
      prefix: 'svc',
      maxBatchPoints: 100,
    });
  });

  test('[timeseries-t129] several matching cache connections stop connect', async () => {
    CacheRedis.create('one').configure({ url: 'redis://127.0.0.1:1' }).attach();
    CacheRedis.create('two').configure({ url: 'redis://127.0.0.1:1' }).attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({ code: 'leyyo.timeseries.ambiguous-share' }),
    );
  });

  test('[timeseries-t130] a shared cache connection set up as a cluster stops connect', async () => {
    CacheRedis.create('cluster').configure({ url: 'redis://127.0.0.1:1' }).cluster().attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({
        code: 'leyyo.cache.redis.not-single-server',
        params: { area: 'timeseries', topology: 'cluster', cache: 'cluster' },
      }),
    );
  });

  test('[timeseries-t131] a shared cache connection set up behind a proxy stops connect', async () => {
    CacheRedis.create('proxy').configure({ url: 'redis://127.0.0.1:1' }).proxy().attach();
    const db = TimeseriesRedis.create().configure({ url: 'redis://127.0.0.1:1' }).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({
        code: 'leyyo.cache.redis.not-single-server',
        params: { area: 'timeseries', topology: 'proxy', cache: 'proxy' },
      }),
    );
  });

  test('[timeseries-t132] escapes the separators of a key, so two series never share one', () => {
    const one = TimeseriesRedis.keyOf('cpu', 'value', { a: 'x:b=y' });
    const two = TimeseriesRedis.keyOf('cpu', 'value', { a: 'x', b: 'y' });
    assert.notEqual(one, two);
    assert.equal(one, 'cpu:value:a=x\\:b\\=y');
    assert.notEqual(TimeseriesRedis.keyOf('a:b', 'c'), TimeseriesRedis.keyOf('a', 'b:c'));
    assert.equal(TimeseriesRedis.keyOf('a\\', 'b'), 'a\\\\:b');
  });

  test('[timeseries-t133] refuses filter values that would change TS.MRANGE', () => {
    const from = new Date(Date.UTC(2026, 0, 1));
    const to = new Date(Date.UTC(2026, 0, 2));
    const range = { measurement: 'cpu', field: 'value', from, to };
    testMatch.same(TimeseriesRedis.filterOf({ ...range, where: { tenant: 'acme-1' } }), [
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
      assert.equal(code, 'leyyo.timeseries.redis.filter-value');
    }
  });
});

// Run against the local ly-redis-cluster and ly-twemproxy when their URLs are set
// (CACHE_REDIS_CLUSTER_URL, CACHE_REDIS_PROXY_URL); skipped otherwise.
const cacheEnv = testTool.envOf('CACHE_REDIS');
const clusterUrl = cacheEnv['clusterUrl'];
const proxyUrl = cacheEnv['proxyUrl'];

describe('servers that are not a single one', () => {
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
  });

  test.skipIf(clusterUrl === undefined)(
    '[timeseries-t134] a Redis Cluster stops connect',
    async () => {
      const db = TimeseriesRedis.create()
        .configure({ url: clusterUrl ?? '' })
        .attach();
      await assert.rejects(
        db.connect(),
        testMatch.error({
          code: 'leyyo.cache.redis.not-single-server',
          params: { area: 'timeseries', topology: 'cluster' },
        }),
      );
    },
  );

  test.skipIf(proxyUrl === undefined)('[timeseries-t135] a proxy stops connect', async () => {
    const db = TimeseriesRedis.create()
      .configure({ url: proxyUrl ?? '' })
      .attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({
        code: 'leyyo.cache.redis.not-single-server',
        params: { area: 'timeseries', topology: 'proxy' },
      }),
    );
  });

  test.skipIf(clusterUrl === undefined)(
    '[timeseries-t136] a shared cache connection on a cluster node, set up without .cluster(), fails its own open and stops connect',
    async () => {
      const root = CacheRedis.create('plain')
        .configure({ url: clusterUrl ?? '' })
        .attach();
      const db = TimeseriesRedis.create()
        .configure({ url: clusterUrl ?? '' })
        .attach();
      try {
        await assert.rejects(
          db.connect(),
          testMatch.error({
            code: 'leyyo.cache.redis.wrong-topology',
            params: { cache: 'plain', server: 'cluster' },
          }),
        );
        // The shared connection found out itself, before it opened.
        assert.equal(root.isConnected, false);
      } finally {
        await root.close();
      }
    },
  );
});

describe('sealed fields', () => {
  test('[timeseries-t137] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesRedisConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, testMatch.someOf(['prefix', 'url']));
    testMatch.same(
      sealed.filter((f) => ['maxBatchPoints'].includes(f ?? '')),
      [],
    );
  });
});

describe('network codes', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t138] a name lookup that fails for now (EAI_AGAIN) is a broken connection; ERR_* is not', () => {
    const db = TimeseriesRedis.create('codes').configure({ url: 'redis://127.0.0.1:1' }).attach();
    const withCode = (code: string): Error => Object.assign(new Error(code), { code });
    assert.ok(db.mapError(withCode('EAI_AGAIN')) instanceof TimeseriesUnavailableError);
    assert.ok(db.mapError(withCode('ENETUNREACH')) instanceof TimeseriesUnavailableError);
    assert.ok(
      !(db.mapError(withCode('ERR_INVALID_ARG_TYPE')) instanceof TimeseriesUnavailableError),
    );
  });
  test('[timeseries-t139] a socket error in the cause chain or in an aggregate is a broken connection', () => {
    const db = TimeseriesRedis.create('causes').configure({ url: 'redis://127.0.0.1:1' }).attach();
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    assert.ok(
      db.mapError(new Error('socket failed', { cause: refused })) instanceof
        TimeseriesUnavailableError,
    );
    assert.ok(
      db.mapError(new AggregateError([refused], 'every address failed')) instanceof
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

describe.skipIf(url === undefined)('row limit', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-redis',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t140] a range of more rows than maxRows is TimeseriesTooManyRowsError', async () => {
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
      assert.ok(error instanceof TimeseriesTooManyRowsError);
      testMatch.like(error.params, {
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

  test('[timeseries-t141] the limit counts the samples of every series together', async () => {
    const db = TimeseriesRedis.create('many')
      .configure({ url: url ?? '', maxRows: 5 })
      .attach();
    await db.connect();
    const m = `many-${String(Date.now())}`;
    try {
      // Four series of two samples: each under maxRows, eight in all.
      await db.write(
        ['a', 'b', 'c', 'd'].flatMap((host) =>
          [0, 1].map((index) => ({
            measurement: m,
            tags: { host },
            fields: { value: index },
            time: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
          })),
        ),
      );
      const error = await testTool.rejectionOf(
        db.range({
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      assert.ok(error instanceof TimeseriesTooManyRowsError);
      testMatch.like(error.params, { op: 'range', maxRows: 5 });
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  });

  test('[timeseries-t142] series of uneven sizes within maxRows are read whole', async () => {
    const db = TimeseriesRedis.create('uneven')
      .configure({ url: url ?? '', maxRows: 6 })
      .attach();
    await db.connect();
    const m = `uneven-${String(Date.now())}`;
    try {
      await db.write([
        ...fivePoints(m),
        {
          measurement: m,
          tags: { host: 'b' },
          fields: { value: 9 },
          time: new Date(Date.UTC(2026, 0, 1)),
        },
      ]);
      const series = await db.range({
        measurement: m,
        field: 'value',
        from: new Date(Date.UTC(2026, 0, 1)),
        to: new Date(Date.UTC(2026, 0, 2)),
        groupBy: ['host'],
      });
      const sizes: Record<string, number> = Object.fromEntries(
        series.map((s) => [s.tags['host'] ?? '', s.points.length]),
      );
      testMatch.same(sizes, { a: 5, b: 1 });
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  });
  test('[timeseries-t143] more series than maxRows are read a round at a time and stop at the limit', async () => {
    const db = TimeseriesRedis.create('wide')
      .configure({ url: url ?? '', maxRows: 2 })
      .attach();
    await db.connect();
    const m = `wide-${String(Date.now())}`;
    try {
      // Four series of one sample: more series than maxRows, four rows in all.
      await db.write(
        ['a', 'b', 'c', 'd'].map((host) => ({
          measurement: m,
          tags: { host },
          fields: { value: 1 },
          time: new Date(Date.UTC(2026, 0, 1)),
        })),
      );
      const range = vi.spyOn(db.native.ts, 'range');
      const mrange = vi.spyOn(db.native.ts, 'mRangeWithLabels');
      try {
        const error = await testTool.rejectionOf(
          db.range({
            measurement: m,
            field: 'value',
            from: new Date(Date.UTC(2026, 0, 1)),
            to: new Date(Date.UTC(2026, 0, 2)),
          }),
        );
        assert.ok(error instanceof TimeseriesTooManyRowsError);
        testMatch.like(error.params, { op: 'range', maxRows: 2 });
        // Never one TS.MRANGE of every series: one sample each, a round of TS.RANGE.
        assert.equal(mrange.mock.calls.length, 0);
        assert.equal(range.mock.calls.length, 4);
      } finally {
        range.mockRestore();
        mrange.mockRestore();
      }
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  });

  test('[timeseries-t144] more series than maxRows with few samples in the range are read with their tags', async () => {
    const db = TimeseriesRedis.create('sparse')
      .configure({ url: url ?? '', maxRows: 2 })
      .attach();
    await db.connect();
    const m = `sparse-${String(Date.now())}`;
    try {
      // Four series; only a and c have a sample in the range.
      await db.write(
        ['a', 'b', 'c', 'd'].map((host) => ({
          measurement: m,
          tags: { host },
          fields: { value: 1 },
          time: new Date(Date.UTC(2026, 0, host === 'a' || host === 'c' ? 1 : 5)),
        })),
      );
      const series = await db.range({
        measurement: m,
        field: 'value',
        from: new Date(Date.UTC(2026, 0, 1)),
        to: new Date(Date.UTC(2026, 0, 2)),
        groupBy: ['host'],
      });
      testMatch.same(series.map((s) => s.tags['host']).sort(), ['a', 'c']);
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  });
});

describe.skipIf(url === undefined)('a shared cache connection that replaces its client', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-redis',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
  });

  test('[timeseries-t145] calls and the ping use the new client, never the closed one', async () => {
    const root = CacheRedis.create('app')
      .configure({ url: url ?? '' })
      .attach();
    await root.connect();
    const db = TimeseriesRedis.create('replaced')
      .configure({ url: url ?? '' })
      .attach();
    await db.connect();
    const m = `replaced-${String(Date.now())}`;
    try {
      assert.equal(db.connection, root);
      const before = root.native;
      // What a cache command that ran out of its time does: a new client, the old one closed.
      (root as unknown as { commandTimedOut(op: string): void }).commandTimedOut('get');
      await vi.waitFor(
        () => {
          assert.notEqual(root.native, before);
          assert.equal(before.isOpen, false);
        },
        { timeout: 5000 },
      );
      assert.equal(db.native, root.native);
      assert.equal(db.connection, root);
      await db.ping();
      await db.write(fivePoints(m));
      const series = await db.range({
        measurement: m,
        field: 'value',
        from: new Date(Date.UTC(2026, 0, 1)),
        to: new Date(Date.UTC(2026, 0, 2)),
      });
      assert.equal(series[0]?.points.length, 5);
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
      await root.close();
    }
  });
});

describe.skipIf(url === undefined)('retention and downsampling', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-redis',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
  });

  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  /** An open connection, and a measurement of its own with what the test made under it. */
  async function open(): Promise<{ db: TimeseriesRedis; m: string; drop: () => Promise<void> }> {
    const db = TimeseriesRedis.create()
      .configure({ url: url ?? '' })
      .attach();
    await db.connect();
    const m = `policy${String(Date.now())}`;
    const drop = async (): Promise<void> => {
      const keys = await db.native.keys(`${m}*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      // The policies of the measurement, in the hash of the connection's prefix.
      await db.native.hDel(db.connection?.fullKey('leyyo_timeseries_policies') ?? '', m);
      await db.close();
    };
    return { db, m, drop };
  }

  test('[timeseries-t202] sets the retention of the series there are and of those written later', async () => {
    const { db, m, drop } = await open();
    try {
      const at = Date.now();
      await db.write([
        { measurement: m, tags: { host: 'a' }, fields: { usage: 1 }, time: new Date(at) },
      ]);
      await db.$leyyo.retain({ measurement: m, keepMs: 30 * DAY });
      await db.write([
        { measurement: m, tags: { host: 'b' }, fields: { usage: 2 }, time: new Date(at) },
      ]);
      const retentionOf = async (host: string): Promise<number> =>
        (await db.native.ts.info(TimeseriesRedis.keyOf(m, 'usage', { host }))).retentionTime;
      assert.equal(await retentionOf('a'), 30 * DAY);
      assert.equal(await retentionOf('b'), 30 * DAY);
      await db.$leyyo.retain({ measurement: m, keepMs: 0 });
      assert.equal(await retentionOf('a'), 0);
    } finally {
      await drop();
    }
  });

  test('[timeseries-t203] compacts every series of the fields into the series of into, also those written later; range reads the buckets', async () => {
    const { db, m, drop } = await open();
    const into = `${m}hourly`;
    const rule = {
      measurement: m,
      into,
      fields: ['usage'],
      fn: 'avg',
      everyMs: HOUR,
      tags: 'all',
      keepMs: 365 * DAY,
    } as const;
    try {
      const hour = Date.UTC(2026, 0, 1);
      const point = (host: string, minute: number, usage: number) => ({
        measurement: m,
        tags: { host },
        fields: { usage, other: 0 },
        time: new Date(hour + minute * 60_000),
      });
      await db.write([point('a', 0, 1)]);
      await db.$leyyo.downsample(rule);
      // Running the step again makes no second rule.
      await db.$leyyo.downsample(rule);
      await db.write([point('a', 10, 3), point('b', 0, 10), point('b', 30, 20)]);
      // A sample of the next hour closes the bucket before it.
      await db.write([point('a', 60, 0), point('b', 60, 0)]);
      const source = await db.native.ts.info(TimeseriesRedis.keyOf(m, 'usage', { host: 'a' }));
      assert.equal(source.rules.length, 1);
      const destination = await db.native.ts.info(
        TimeseriesRedis.keyOf(into, 'usage', { host: 'a' }),
      );
      assert.equal(destination.retentionTime, 365 * DAY);
      // The field left out of the rule has none.
      const other = await db.native.ts.info(TimeseriesRedis.keyOf(m, 'other', { host: 'a' }));
      assert.equal(other.rules.length, 0);
      const series = await db.range({
        measurement: into,
        field: 'usage',
        from: new Date(hour),
        to: new Date(hour + HOUR),
        groupBy: ['host'],
      });
      testMatch.same(
        series
          .map((s) => [s.tags['host'], s.points.map((p) => p.value)])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        // The sample of host a written before the rule is not compacted.
        [
          ['a', [3]],
          ['b', [15]],
        ],
      );
    } finally {
      await drop();
    }
  });

  test('[timeseries-t204] no measurement and a list of tags are refused with a developer error', async () => {
    const { db, drop } = await open();
    try {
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
            tags: ['host'],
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
    } finally {
      await drop();
    }
  });
});

describe.skipIf(url === undefined)('aggregation in the database', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-redis',
    target: 'Redis 8 (redis:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  /** Runs `body` on a connection with `maxRows`, with a fresh measurement removed afterwards. */
  const withMeasurement = async (
    maxRows: number,
    body: (db: TimeseriesRedis, m: string) => Promise<void>,
  ): Promise<void> => {
    const db = TimeseriesRedis.create('aggr')
      .configure({ url: url ?? '', maxRows })
      .attach();
    await db.connect();
    const m = `aggr-${String(Date.now())}`;
    try {
      await body(db, m);
    } finally {
      const keys = await db.native.keys(`${m}:*`);
      if (keys.length > 0) {
        await db.native.del(keys);
      }
      await db.close();
    }
  };
  const day = { from: new Date(Date.UTC(2026, 0, 1)), to: new Date(Date.UTC(2026, 0, 2)) };

  test('[timeseries-t208] maxRows counts the buckets: five samples in one bucket pass a limit of three', async () => {
    await withMeasurement(3, async (db, m) => {
      await db.write(fivePoints(m));
      const [series] = await db.range({
        measurement: m,
        field: 'value',
        ...day,
        aggregate: { fn: 'sum', everyMs: 60_000 },
      });
      testMatch.same(series?.points, [{ time: new Date(Date.UTC(2026, 0, 1)), value: 10 }]);
    });
  });

  test('[timeseries-t209] the series of one group are merged: avg over all their samples, not the avg of the avgs', async () => {
    await withMeasurement(100, async (db, m) => {
      const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
      // Host a holds 1, 2, 3 and host b holds 10 in the same minute, both in region eu.
      await db.write([
        ...[1, 2, 3].map((value, index) => ({
          measurement: m,
          tags: { host: 'a', region: 'eu' },
          fields: { value },
          time: at(index),
        })),
        { measurement: m, tags: { host: 'b', region: 'eu' }, fields: { value: 10 }, time: at(5) },
      ]);
      const range = { measurement: m, field: 'value', ...day, groupBy: ['region'] };
      const avg = await db.range({ ...range, aggregate: { fn: 'avg', everyMs: 60_000 } });
      testMatch.like(avg, [{ tags: { region: 'eu' }, points: [{ value: 4 }] }]);
      const max = await db.range({ ...range, aggregate: { fn: 'max', everyMs: 60_000 } });
      testMatch.like(max, [{ points: [{ value: 10 }] }]);
      const count = await db.range({ ...range, aggregate: { fn: 'count', everyMs: 60_000 } });
      testMatch.like(count, [{ points: [{ value: 4 }] }]);
    });
  });

  test('[timeseries-t210] first and last over several series of a group read the samples, so the earliest wins', async () => {
    await withMeasurement(100, async (db, m) => {
      const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
      await db.write([
        { measurement: m, tags: { host: 'a', region: 'eu' }, fields: { value: 7 }, time: at(30) },
        { measurement: m, tags: { host: 'b', region: 'eu' }, fields: { value: 3 }, time: at(10) },
      ]);
      const range = { measurement: m, field: 'value', ...day, groupBy: ['region'] };
      const first = await db.range({ ...range, aggregate: { fn: 'first', everyMs: 60_000 } });
      testMatch.like(first, [{ points: [{ value: 3 }] }]);
      const last = await db.range({ ...range, aggregate: { fn: 'last', everyMs: 60_000 } });
      testMatch.like(last, [{ points: [{ value: 7 }] }]);
    });
  });
});
