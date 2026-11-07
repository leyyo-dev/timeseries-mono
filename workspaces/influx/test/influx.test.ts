import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { InfluxTimeseries, influxdb } from '@leyyo/timeseries-influx';

// Runs against a real server when INFLUX_URL is set (http://:token@host:8181/database, the token
// as the password; any value for a server without auth); skipped otherwise.
const url = process.env['INFLUX_URL'];

/** The options of `.influx(...)` from a URL. */
function optionsOf(value: string): influxdb.ClientOptions {
  const parsed = new URL(value);
  return {
    host: `${parsed.protocol}//${parsed.host}`,
    database: parsed.pathname.slice(1),
    // The client needs a token even when the server checks none.
    token: decodeURIComponent(parsed.password) || 'none',
    authScheme: 'Bearer',
  };
}

/** A time the server gives back, in milliseconds. */
function msOf(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value / 1_000_000n) : Number(value);
}

describe.skipIf(url === undefined)('[2] InfluxDB server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      const setup = InfluxTimeseries.create(name).influx(optionsOf(url ?? ''));
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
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
    expect(() => InfluxTimeseries.create().influx({ host: 'http://localhost:1' }).attach()).toThrow(
      DeveloperError,
    );
  });

  it('[3.1.2] maps HTTP statuses of writes', () => {
    const db = InfluxTimeseries.create().influx(options).attach();
    const http = (status: number): Error => new influxdb.HttpError(status, 'x');
    expect(db.mapError(http(400))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(http(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(http(429))).toBeInstanceOf(TimeseriesQuotaError);
    expect(db.mapError(http(503))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(new influxdb.RequestTimedOutError())).toBeInstanceOf(
      TimeseriesUnavailableError,
    );
  });

  it('[3.1.3] maps gRPC codes of queries and socket errors', () => {
    const db = InfluxTimeseries.create().influx(options).attach();
    const grpc = (code: string): Error => Object.assign(new Error('flight'), { code });
    expect(db.mapError(grpc('INVALID_ARGUMENT'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(grpc('UNAUTHENTICATED'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(grpc('UNAVAILABLE'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(grpc('INTERNAL'))).toBeInstanceOf(TimeseriesDatabaseError);
    expect(
      db.mapError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
    ).toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = InfluxTimeseries.create().influx(options).attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
