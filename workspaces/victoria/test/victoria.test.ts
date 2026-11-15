import { afterAll, afterEach, beforeAll, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import {
  TIMESERIES_VICTORIA_CONFIG,
  TimeseriesVictoria,
  TimeseriesVictoriaConfig,
  type VictoriaSeries,
} from '@leyyo/timeseries-victoria';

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

describe.skipIf(url === undefined)('[2] VictoriaMetrics server', () => {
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
    read: async (db, m) => {
      // Points become searchable after a flush; a range selector gives the raw samples.
      await (db as TimeseriesVictoria).native.get('internal/force_flush');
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

describe('[3.1] line protocol and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[3.1.1] writes a line per point, escaping names, numbers only', () => {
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

  test('[3.1.2] maps the statuses of the API and broken connections', () => {
    const db = TimeseriesVictoria.create().configure({ url: 'http://127.0.0.1:1' }).attach();
    const status = (value: number): BaseError => new BaseError('http failed', { status: value });
    assert.ok(db.mapError(status(422)) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(status(401)) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(status(429)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(status(503)) instanceof TimeseriesUnavailableError);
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

  test('[3.1.3] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesVictoria.create().configure({ url: 'http://127.0.0.1:1' }).attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
  });

  test('[3.1.4] refuses a line break in the measurement, a tag or a field name', () => {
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
});

describe.skipIf(url === undefined)('[4.1] PromQL', () => {
  test('[4.1.1] runs an instant and a range query; the rows are the series', async () => {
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

describe('[3.2] config', () => {
  afterEach(() => {
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[3.2.1] a named connection reads TIMESERIES_VICTORIA_<NAME>_*', () => {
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

describe('[3.3] sealed fields', () => {
  test('[3.3.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesVictoriaConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['password', 'token', 'url', 'user']);
  });
});
