import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BaseError, DeveloperError, provider } from '@leyyo/core';
import { HttpClientNetworkError } from '@leyyo/http';
import { AxiosProvider } from '@leyyo/http-axios';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { VictoriaTimeseries, type VictoriaSeries } from '@leyyo/timeseries-victoria';

// Runs against a real server when VICTORIA_URL is set (http://host:8428, started with a long
// -retentionPeriod: the suite writes points of 2026-01-01); skipped otherwise.
const url = process.env['VICTORIA_URL'];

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
      const setup = VictoriaTimeseries.create(name).victoria({ url: url ?? '' });
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
    },
    drop: async (db, m) => {
      await (db as VictoriaTimeseries).native.post('api/v1/admin/tsdb/delete_series', undefined, {
        query: { 'match[]': `{__name__="${m}_value"}` },
      });
    },
    read: async (db, m) => {
      // Points become searchable after a flush; a range selector gives the raw samples.
      await (db as VictoriaTimeseries).native.get('internal/force_flush');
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
  it('[3.1.1] writes a line per point, escaping names, numbers only', () => {
    const time = new Date(Date.UTC(2026, 0, 1));
    expect(
      VictoriaTimeseries.linesOf([
        {
          measurement: 'cpu load',
          tags: { 'host name': 'a,b', region: 'eu=1' },
          fields: { value: 1.5, up: true, count: 3n },
          time,
        },
      ]),
    ).toBe(
      `cpu\\ load,host\\ name=a\\,b,region=eu\\=1 value=1.5,up=1,count=3 ${String(time.getTime())}`,
    );
    expect(() =>
      VictoriaTimeseries.linesOf([{ measurement: 'm', fields: { text: 'x' }, time }]),
    ).toThrow(DeveloperError);
  });

  it('[3.1.2] maps the statuses of the API and broken connections', () => {
    const db = VictoriaTimeseries.create().victoria({ url: 'http://127.0.0.1:1' }).attach();
    const status = (value: number): BaseError => new BaseError('http failed', { status: value });
    expect(db.mapError(status(422))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(status(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(status(429))).toBeInstanceOf(TimeseriesQuotaError);
    expect(db.mapError(status(503))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(status(500))).toBeInstanceOf(TimeseriesDatabaseError);
    expect(db.mapError(HttpClientNetworkError.from(new Error('refused'), {}))).toBeInstanceOf(
      TimeseriesUnavailableError,
    );
    timeseries.$testReset();
  });

  it('[3.1.3] a server that cannot be reached stops connect', async () => {
    const db = VictoriaTimeseries.create().victoria({ url: 'http://127.0.0.1:1' }).attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    timeseries.$testReset();
  });
});

describe.skipIf(url === undefined)('[4.1] PromQL', () => {
  it('[4.1.1] runs an instant and a range query; the rows are the series', async () => {
    const db = VictoriaTimeseries.create('promql')
      .victoria({ url: url ?? '' })
      .attach();
    await db.connect();
    const instant = await db.query<VictoriaSeries>('vector(42)');
    expect(instant.rows[0]?.value?.[1]).toBe('42');
    const now = new Date();
    const range = await db.query<VictoriaSeries>('vector(1)', {
      start: new Date(now.getTime() - 60_000),
      end: now,
      step: '30s',
    });
    expect(range.rows[0]?.values?.length).toBeGreaterThan(0);
    await expect(db.query('vector(1)', [1])).rejects.toThrow(DeveloperError);
    await db.close();
    timeseries.$testReset();
  });
});
