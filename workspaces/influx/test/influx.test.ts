import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  config,
  ConfigLoadError,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  sourceHookTool,
  type SourceOpened,
} from '@leyyo/core';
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
  influxdb,
  TIMESERIES_INFLUX_CONFIG,
  TimeseriesInflux,
  TimeseriesInfluxConfig,
} from '@leyyo/timeseries-influx';

// Runs against a real server when TIMESERIES_INFLUX_HOST is set (with TIMESERIES_INFLUX_DATABASE and
// TIMESERIES_INFLUX_TOKEN; any token for a server without auth); skipped otherwise.
const host = process.env['TIMESERIES_INFLUX_HOST'];
const server = {
  host: host ?? '',
  database: process.env['TIMESERIES_INFLUX_DATABASE'] ?? 'leyyo_test',
  // The client needs a token even when the server checks none.
  token: process.env['TIMESERIES_INFLUX_TOKEN'] ?? 'none',
};

/** A time the server gives back, in milliseconds. */
function msOf(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value / 1_000_000n) : Number(value);
}

describe.skipIf(host === undefined)('[2] InfluxDB server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesInflux.create(name)
        .configure({ ...server, ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .native({ authScheme: 'Bearer' })
        .attach();
    },
    read: async (db, measurement) => {
      const result = await db
        .query<{ time: unknown; host: string; value: number }>(
          `SELECT time, host, value FROM "${measurement}" ORDER BY time`,
        )
        .catch((e: unknown) => {
          // The table exists once the first point is written.
          if (e instanceof TimeseriesQueryError) {
            return { rows: [] };
          }
          throw e;
        });
      return result.rows.map((r) => ({ time: msOf(r.time), host: r.host, value: r.value }));
    },
    wrongQuery: (m) => `SELECT nope FROM "${m}"`,
  });
});

describe('[3.1] setup and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  const options = { host: 'http://127.0.0.1:1', database: 'metrics', token: 'x' };

  it('[3.1.1] the database is required', () => {
    expect(() =>
      TimeseriesInflux.create().configure({ host: 'http://localhost:1', database: '' }).attach(),
    ).toThrow(DeveloperError);
  });

  it('[3.1.2] maps HTTP statuses of writes', () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    const http = (status: number): Error => new influxdb.HttpError(status, 'x');
    expect(db.mapError(http(400))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(http(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(http(429))).toBeInstanceOf(TimeseriesQuotaError);
    expect(db.mapError(http(503))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(new influxdb.RequestTimedOutError())).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(http(504))).toBeInstanceOf(TimeseriesTimeoutError);
  });

  it('[3.1.3] maps gRPC codes of queries and socket errors', () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    const grpc = (code: string): Error => Object.assign(new Error('flight'), { code });
    expect(db.mapError(grpc('INVALID_ARGUMENT'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(grpc('UNAUTHENTICATED'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(grpc('UNAVAILABLE'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(grpc('DEADLINE_EXCEEDED'))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(grpc('INTERNAL'))).toBeInstanceOf(TimeseriesDatabaseError);
    expect(
      db.mapError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    ).toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});

describe('[3.2] config', () => {
  afterEach(() => {
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.2.1] the client variables are aliases of TIMESERIES_INFLUX_*', () => {
    for (const key of ['TIMESERIES_INFLUX_HOST', 'TIMESERIES_INFLUX_DATABASE']) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv('INFLUX_HOST', 'http://influx:8181');
    vi.stubEnv('INFLUX_DATABASE', 'metrics');
    vi.stubEnv('TIMESERIES_INFLUX_MAX_BATCH_POINTS', '100');
    const db = TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(db.$leyyo.options()).toMatchObject({
      host: 'http://influx:8181',
      database: 'metrics',
      maxBatchPoints: 100,
    });
  });

  it('[3.2.2] a missing config stops connect with the config error', async () => {
    for (const key of ['TIMESERIES_INFLUX_HOST', 'INFLUX_HOST']) {
      vi.stubEnv(key, undefined);
    }
    const db = TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await expect(db.connect()).rejects.toBeInstanceOf(ConfigLoadError);
  });
});

describe('[3.3] hooks', () => {
  const key = { id: 'k1', secret: 'hook-key' };
  /** Lets the hooks, which run after the work without being awaited, finish. */
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    // No server: the driver's own open and close are replaced.
    const proto = TimeseriesInflux.prototype as unknown as {
      open(): Promise<unknown>;
      shut(native: unknown): Promise<void>;
    };
    vi.spyOn(proto, 'open').mockResolvedValue({});
    vi.spyOn(proto, 'shut').mockResolvedValue(undefined);
  });

  afterEach(() => {
    timeseries.$testReset();

    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('[3.3.1] the token given in options reaches a hook as a digest, never in clear', async () => {
    const events: SourceOpened[] = [];
    timeseries.hook({ opened: (e) => void events.push(e) }, { digestKey: key });
    const db = TimeseriesInflux.create()
      .configure({ host: 'http://influx:8181', database: 'metrics', token: 'the-token' })
      .attach();
    await db.connect();
    await flush();
    expect(events[0]).toMatchObject({
      area: 'timeseries',
      tech: 'influx',
      name: 'main',
      given: 'options',
      fields: { host: 'http://influx:8181', database: 'metrics' },
    });
    expect(events[0]?.fields['token']).toEqual(sourceHookTool.digest('the-token', key));
    expect(JSON.stringify(events)).not.toContain('the-token');
    await db.close();
  });

  it('[3.3.2] a hook without a key leaves the secret out and names it in omitted', async () => {
    const sent: object[] = [];
    timeseries.hook({
      send: (_channel, data) => {
        sent.push(data);
        return Promise.resolve();
      },
      request: () => Promise.reject(new Error('not used')),
      consume: () => Promise.resolve(() => Promise.resolve()),
    });
    const db = TimeseriesInflux.create()
      .configure({ host: 'http://influx:8181', database: 'metrics', token: 'the-token' })
      .attach();
    await db.connect();
    await flush();
    expect(sent[0]).toMatchObject({ omitted: ['token'] });
    expect(JSON.stringify(sent)).not.toContain('the-token');
    await db.close();
  });
});

describe('[3.4] sealed fields', () => {
  it('[3.4.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesInfluxConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['database', 'host', 'token']);
  });
});
