import { afterAll, afterEach, beforeAll, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  BaseError,
  config,
  DeveloperError,
  envSource,
  provider,
  registry,
  Sealed,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { HttpClientNetworkError, HttpClientTimeoutError } from '@leyyo/http';
import { AxiosProvider } from '@leyyo/http-axios';
import {
  timeseries,
  TimeseriesAuthenticationError,
  type TimeseriesBase,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries-testing';
import {
  TIMESERIES_VICTORIA_CONFIG,
  TimeseriesVictoria,
  TimeseriesVictoriaConfig,
  type VictoriaSeries,
} from '@leyyo/timeseries-victoria';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when TIMESERIES_VICTORIA_URL is set (http://host:8428, started with a long
// -retentionPeriod: the suite writes points of 2026-01-01); skipped otherwise.
const env = testTool.envOf('TIMESERIES_VICTORIA');
const url = env['url'];

// The provider that sends the requests of @leyyo/http.
beforeAll(() => {
  AxiosProvider.create().client({ timeoutMs: 10_000 }).attach();
});

afterAll(() => {
  provider.$testClear('http-client');
});

/**
 * Makes the points written so far searchable: `/internal/force_flush`, the call VictoriaMetrics has
 * for tests (its documentation advises against it in production).
 */
const flush = async (db: TimeseriesBase): Promise<void> => {
  await (db as TimeseriesVictoria).native.get('internal/force_flush');
};

describe.skipIf(url === undefined)('VictoriaMetrics server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-victoria',
    target: 'VictoriaMetrics (victoriametrics/victoria-metrics:latest)',
    kind: 'container',
  });
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesVictoria.create(name)
        .configure({ url: url ?? '', ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach();
    },
    drop: async (db, m) => {
      await (db as TimeseriesVictoria).native.post('api/v1/admin/tsdb/delete_series', undefined, {
        query: { 'match[]': `{__name__="${m}_value"}` },
      });
    },
    // Points are searchable a few seconds after the write, and a selector asked before that keeps
    // its empty answer for some seconds more; the flush for tests makes them readable at once.
    settle: flush,
    read: async (db, m) => {
      // A range selector gives the raw samples.
      await flush(db);
      const { rows } = await db.query<VictoriaSeries>(`${m}_value[3650d]`, { time: new Date() });
      return rows
        .flatMap((r) =>
          (r.values ?? []).map(([t, v]) => ({
            time: Math.round(t * 1000),
            host: String(r.metric['host']),
            value: Number(v),
          })),
        )
        .sort((x, y) => x.time - y.time);
    },
    wrongQuery: () => 'sum(',
  });
});

describe('line protocol and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t146] writes a line per point, escaping names, numbers only', () => {
    const time = new Date(Date.UTC(2026, 0, 1));
    assert.equal(
      TimeseriesVictoria.linesOf([
        {
          measurement: 'cpu load',
          tags: { 'host name': 'a,b', region: 'eu=1' },
          fields: { value: 1.5, up: true, count: 3n },
          time,
        },
      ]),
      `cpu\\ load,host\\ name=a\\,b,region=eu\\=1 value=1.5,up=1,count=3 ${String(time.getTime())}`,
    );
    assert.throws(
      () => TimeseriesVictoria.linesOf([{ measurement: 'm', fields: { text: 'x' }, time }]),
      DeveloperError,
    );
  });

  test('[timeseries-t147] maps the statuses of the API and broken connections', () => {
    const db = TimeseriesVictoria.create().configure({ url: 'http://127.0.0.1:1' }).attach();
    const status = (value: number): BaseError => new BaseError('http failed', { status: value });
    assert.ok(db.mapError(status(422)) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(status(401)) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(status(429)) instanceof TimeseriesQuotaError);
    // Busy (503) is a quota; a proxy's 502 a failure of the database: neither drops the connection.
    assert.ok(db.mapError(status(503)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(status(502)) instanceof TimeseriesDatabaseError);
    assert.ok(db.mapError(status(500)) instanceof TimeseriesDatabaseError);
    assert.ok(
      db.mapError(HttpClientNetworkError.from(new Error('refused'), {})) instanceof
        TimeseriesUnavailableError,
    );
    assert.ok(db.mapError(status(504)) instanceof TimeseriesTimeoutError);
    assert.ok(
      db.mapError(HttpClientTimeoutError.from(new Error('slow'), {})) instanceof
        TimeseriesTimeoutError,
    );
  });

  test('[timeseries-t148] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesVictoria.create().configure({ url: 'http://127.0.0.1:1' }).attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
  });

  test('[timeseries-t149] refuses a line break in the measurement, a tag or a field name', () => {
    const time = new Date(Date.UTC(2026, 0, 1));
    const injected = 'a\nother,tenant=b value=1 0';
    const wrong = [
      { measurement: injected, fields: { value: 1 }, time },
      { measurement: 'm', tags: { tenant: injected }, fields: { value: 1 }, time },
      { measurement: 'm', tags: { [injected]: 'a' }, fields: { value: 1 }, time },
      { measurement: 'm', tags: { tenant: 'a\rb' }, fields: { value: 1 }, time },
      { measurement: 'm', fields: { [injected]: 1 }, time },
    ];
    for (const point of wrong) {
      let code: string | undefined;
      try {
        TimeseriesVictoria.linesOf([point]);
      } catch (e) {
        code = (e as DeveloperError).code;
      }
      assert.equal(code, 'leyyo.timeseries.victoria.line-break');
    }
  });

  test('[timeseries-t158] a string field is refused with the key of VictoriaMetrics', () => {
    const time = new Date(Date.UTC(2026, 0, 1));
    assert.throws(
      () => TimeseriesVictoria.linesOf([{ measurement: 'm', fields: { status: 'up' }, time }]),
      testMatch.error({
        code: 'leyyo.timeseries.victoria.not-a-number',
        message: 'VictoriaMetrics stores only numbers; the string field status cannot be written',
      }),
    );
  });
});

describe.skipIf(url === undefined)('PromQL', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-victoria',
    target: 'VictoriaMetrics (victoriametrics/victoria-metrics:latest)',
    kind: 'container',
  });
  test('[timeseries-t150] runs an instant and a range query; the rows are the series', async () => {
    const db = TimeseriesVictoria.create('promql')
      .configure({ url: url ?? '' })
      .attach();
    onTestFinished(async () => {
      await db.close();
      timeseries.$testReset();
    });
    await db.connect();
    const instant = await db.query<VictoriaSeries>('vector(42)');
    assert.equal(instant.rows[0]?.value?.[1], '42');
    const now = new Date();
    const range = await db.query<VictoriaSeries>('vector(1)', {
      start: new Date(now.getTime() - 60_000),
      end: now,
      step: '30s',
    });
    assert.ok((range.rows[0]?.values?.length ?? NaN) > 0);
    await assert.rejects(db.query('vector(1)', [1]), DeveloperError);
  });
});

describe.skipIf(url === undefined)('buckets in the database', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-victoria',
    target: 'VictoriaMetrics (victoriametrics/victoria-metrics:latest)',
    kind: 'container',
  });
  test('[timeseries-t211] range aggregates in VictoriaMetrics, the buckets cut by from and to; maxRows counts buckets', async () => {
    const db = TimeseriesVictoria.create('buckets')
      .configure({ url: url ?? '', maxRows: 4 })
      .attach();
    onTestFinished(async () => {
      await db.close();
      timeseries.$testReset();
    });
    await db.connect();
    const measurement = `leyyo_buckets_${String(process.pid)}_${String(Date.now())}`;
    const base = Date.UTC(2026, 0, 2);
    const at = (seconds: number) => new Date(base + seconds * 1000);
    const samples: [number, string, number][] = [
      [2, 'a', 1],
      [4, 'a', 2],
      [12, 'a', 3],
      [18, 'a', 4],
      [25, 'a', 5],
      [3, 'b', 10],
      [14, 'b', 20],
    ];
    await db.write(
      samples.map(([seconds, host, value]) => ({
        measurement,
        tags: { host },
        fields: { value },
        time: at(seconds),
      })),
    );
    // [3 s, 23 s): the first bucket is cut by from, the last one by to (and has no points).
    const shapeOf = async (fn: 'avg' | 'min' | 'max' | 'sum' | 'count', groupBy?: string[]) =>
      (
        await db.range({
          measurement,
          field: 'value',
          from: at(3),
          to: at(23),
          ...(groupBy === undefined ? {} : { groupBy }),
          aggregate: { fn, everyMs: 10_000 },
        })
      ).map((r) => [r.tags, r.points.map((p) => [(p.time.getTime() - base) / 1000, p.value])]);
    // A new series shows in queries a few seconds after it is written; the flush shows it at once.
    await flush(db);
    testMatch.same(await shapeOf('count'), [
      [
        {},
        [
          [0, 2],
          [10, 3],
        ],
      ],
    ]);
    testMatch.same(await shapeOf('avg'), [
      [
        {},
        [
          [0, 6],
          [10, 9],
        ],
      ],
    ]);
    testMatch.same(await shapeOf('sum'), [
      [
        {},
        [
          [0, 12],
          [10, 27],
        ],
      ],
    ]);
    testMatch.same(await shapeOf('min'), [
      [
        {},
        [
          [0, 2],
          [10, 3],
        ],
      ],
    ]);
    testMatch.same(await shapeOf('max'), [
      [
        {},
        [
          [0, 10],
          [10, 20],
        ],
      ],
    ]);
    // Within a group the average is its sum over its count, never an average of averages.
    testMatch.same(await shapeOf('avg', ['host']), [
      [
        { host: 'a' },
        [
          [0, 2],
          [10, 3.5],
        ],
      ],
      [
        { host: 'b' },
        [
          [0, 10],
          [10, 20],
        ],
      ],
    ]);
    // The five raw points of the range pass maxRows; its four buckets of two hosts do not.
    await assert.rejects(
      db.range({ measurement, field: 'value', from: at(3), to: at(23) }),
      TimeseriesTooManyRowsError,
    );
  }, 30_000);
});

describe('bucket queries', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t214] full buckets go to query_range in parts of 30000 points, cut buckets to instant queries at their end', async () => {
    const asked: URLSearchParams[] = [];
    const server = createServer((req, res) => {
      const address = new URL(req.url ?? '/', 'http://localhost');
      if (address.pathname.startsWith('/health')) {
        res.end('OK');
        return;
      }
      asked.push(address.searchParams);
      res.setHeader('content-type', 'application/json');
      res.end('{"status":"success","data":{"result":[]}}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(
      () =>
        new Promise<void>((resolve) =>
          server.close(() => {
            resolve();
          }),
        ),
    );
    const { port } = server.address() as AddressInfo;
    const db = TimeseriesVictoria.create()
      .configure({ url: `http://127.0.0.1:${String(port)}` })
      .attach();
    await db.connect();
    await db.range({
      measurement: 'cpu',
      field: 'usage',
      from: new Date(500),
      to: new Date(65_000_500),
      groupBy: ['host'],
      aggregate: { fn: 'avg', everyMs: 1000 },
    });
    await db.close();
    const byPath = (path: string) =>
      asked.filter((q) => q.has('start') === (path === 'range')).map((q) => Object.fromEntries(q));
    testMatch.same(
      byPath('range').map((q) => [q['start'], q['end'], q['step'], q['latency_offset']]),
      [
        ['2', '30001', '1000ms', '1ms'],
        ['30002', '60001', '1000ms', '1ms'],
        ['60002', '65000', '1000ms', '1ms'],
      ],
    );
    assert.equal(
      byPath('range')[0]?.['query'],
      'sum by (host) (sum_over_time({__name__="cpu_usage"}[1000ms] offset 1ms)) / sum by (host) (count_over_time({__name__="cpu_usage"}[1000ms] offset 1ms))',
    );
    testMatch.same(
      byPath('instant').map((q) => [q['time'], q['query']?.match(/\[(\d+ms)\]/)?.[1]]),
      testMatch.someOf([
        ['0.999', '500ms'],
        ['65000.499', '500ms'],
      ]),
    );
    assert.equal(byPath('instant').length, 2);
  });
});

describe('config', () => {
  afterEach(() => {
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[timeseries-t151] a named connection reads TIMESERIES_VICTORIA_<NAME>_*', () => {
    vi.stubEnv('TIMESERIES_VICTORIA_METRICS_URL', 'http://victoria:8428');
    vi.stubEnv('TIMESERIES_VICTORIA_METRICS_USER', 'reader');
    vi.stubEnv('TIMESERIES_VICTORIA_METRICS_PASSWORD', 'secret');
    const db = TimeseriesVictoria.create('metrics').configure(TIMESERIES_VICTORIA_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      url: 'http://victoria:8428',
      user: 'reader',
      password: 'secret',
    });
  });
});

describe('sealed fields', () => {
  test('[timeseries-t152] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesVictoriaConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['insecure', 'password', 'token', 'url', 'user']);
  });
});

describe('answer size', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  /** A sample of the query API: seconds since the epoch and the value as text. */
  const sample = (index: number): string => `[${String(1767225600 + index)},"${String(index)}"]`;

  /**
   * A server of the query API that answers `samples` samples of one series, written in chunks,
   * and tells whether the whole answer was written before the client closed the connection.
   */
  const startServer = async (
    samples: number,
  ): Promise<{ url: string; isWhole: () => boolean; stop: () => Promise<void> }> => {
    let isWhole = false;
    const write = async (res: ServerResponse): Promise<void> => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":"success","data":{"resultType":"matrix","result":[');
      res.write('{"metric":{"__name__":"cpu_value"},"values":[');
      const chunk = 2_000;
      for (let start = 0; start < samples && !res.destroyed; start += chunk) {
        const end = Math.min(samples, start + chunk);
        const part = Array.from({ length: end - start }, (_, i) => sample(start + i)).join(',');
        res.write(start === 0 ? part : `,${part}`);
        // Lets the client read, and close the connection, between the chunks.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (!res.destroyed) {
        res.end(']}]}}');
        isWhole = true;
      }
    };
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/health') === true) {
        res.end('OK');
        return;
      }
      void write(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${String(port)}`,
      isWhole: () => isWhole,
      stop: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  };

  test('[timeseries-t153] an answer longer than maxRows rows take stops being read with TimeseriesTooManyRowsError', async () => {
    // About 5 MB of samples; 10 rows allow about 1 MB.
    const server = await startServer(200_000);
    const db = TimeseriesVictoria.create('large')
      .configure({ url: server.url, maxRows: 10 })
      .attach();
    try {
      await db.connect();
      const range = await testTool.rejectionOf(
        db.range({
          measurement: 'cpu',
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      assert.ok(range instanceof TimeseriesTooManyRowsError);
      testMatch.like(range.params, { op: 'range', maxRows: 10 });
      const query = await testTool.rejectionOf(db.query('cpu_value[1d]'));
      assert.ok(query instanceof TimeseriesTooManyRowsError);
      testMatch.like(query.params, { op: 'query', maxRows: 10 });
      assert.equal(server.isWhole(), false);
    } finally {
      await db.close();
      await server.stop();
    }
  });

  test('[timeseries-t154] an answer within maxRows is read whole', async () => {
    const server = await startServer(5);
    const db = TimeseriesVictoria.create('small')
      .configure({ url: server.url, maxRows: 10 })
      .attach();
    try {
      await db.connect();
      const series = await db.range({
        measurement: 'cpu',
        field: 'value',
        from: new Date(Date.UTC(2026, 0, 1)),
        to: new Date(Date.UTC(2026, 0, 2)),
      });
      assert.equal(series[0]?.points.length, 5);
    } finally {
      await db.close();
      await server.stop();
    }
  });
  /** A server of the query API that gives `answer` and records the query of every request. */
  const answerServer = async (
    answer: string,
  ): Promise<{ url: string; queries: URLSearchParams[]; stop: () => Promise<void> }> => {
    const queries: URLSearchParams[] = [];
    const server = createServer((req, res) => {
      const at = new URL(req.url ?? '/', 'http://localhost');
      if (at.pathname === '/health') {
        res.end('OK');
        return;
      }
      queries.push(at.searchParams);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(answer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${String(port)}`,
      queries,
      stop: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    };
  };

  test('[timeseries-t155] a partial answer of a cluster is never read as a whole one; a query that allows it keeps it', async () => {
    const server = await answerServer(
      '{"status":"success","isPartial":true,"data":{"resultType":"matrix","result":[{"metric":{"__name__":"cpu_value"},"values":[[1767225600,"1"]]}]}}',
    );
    const db = TimeseriesVictoria.create('partial').configure({ url: server.url }).attach();
    try {
      await db.connect();
      const range = await testTool.rejectionOf(
        db.range({
          measurement: 'cpu',
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      assert.ok(range instanceof TimeseriesDatabaseError);
      testMatch.like(range.params, { op: 'range', isPartial: true });
      const query = await testTool.rejectionOf(db.query('cpu_value[1d]'));
      assert.ok(query instanceof TimeseriesDatabaseError);
      const allowed = await db.query('cpu_value[1d]', { deny_partial_response: 0 });
      assert.equal(allowed.rows.length, 1);
      testMatch.same(
        server.queries.map((q) => q.get('deny_partial_response')),
        ['1', '1', '0'],
      );
      // A failure of the database, never a broken connection.
      assert.equal(db.isConnected, true);
      await db.ping();
    } finally {
      await db.close();
      await server.stop();
    }
  });

  test('[timeseries-t156] timeoutMs 0 opens the connection: no limit of a call, the provider limits each request', async () => {
    const server = await answerServer('{"status":"success","data":{"result":[]}}');
    const db = TimeseriesVictoria.create('no-limit')
      .configure({ url: server.url, timeoutMs: 0 })
      .attach();
    try {
      await db.connect();
      const result = await db.query('up');
      assert.equal(result.rows.length, 0);
    } finally {
      await db.close();
      await server.stop();
    }
  });
});

describe('retention and downsampling', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t193] both are refused with the flags of the server to set instead, before anything connects', async () => {
    const db = TimeseriesVictoria.create().configure({ url: 'http://127.0.0.1:1' }).attach();
    const retention = await testTool.rejectionOf(
      db.$leyyo.retain({ measurement: 'cpu', keepMs: 86_400_000 }),
    );
    assert.ok(retention instanceof DeveloperError);
    assert.equal(retention.code, 'leyyo.timeseries.no-retention');
    assert.match(String(retention.params['fix']), /-retentionPeriod/);
    const downsampling = await testTool.rejectionOf(
      db.$leyyo.downsample({
        measurement: 'cpu',
        into: 'cpu_1h',
        fields: ['usage'],
        fn: 'avg',
        everyMs: 3_600_000,
        tags: 'all',
      }),
    );
    assert.ok(downsampling instanceof DeveloperError);
    assert.equal(downsampling.code, 'leyyo.timeseries.no-downsampling');
    assert.match(String(downsampling.params['fix']), /-downsampling\.period/);
    assert.equal(db.isConnected, false);
  });
});
