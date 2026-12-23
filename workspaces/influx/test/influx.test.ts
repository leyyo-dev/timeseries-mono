import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries-testing';
import {
  TIMESERIES_INFLUX_CONFIG,
  TimeseriesInflux,
  TimeseriesInfluxConfig,
} from '@leyyo/timeseries-influx';
import { influxdb } from '@leyyo/timeseries-influx/sdk';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when TIMESERIES_INFLUX_HOST is set (with TIMESERIES_INFLUX_DATABASE and
// TIMESERIES_INFLUX_TOKEN; any token for a server without auth); skipped otherwise.
const env = testTool.envOf('TIMESERIES_INFLUX');
const host = env['host'];
const server = {
  host: host ?? '',
  database: env['database'] ?? 'leyyo_test',
  // The client needs a token even when the server checks none.
  token: env['token'] ?? 'none',
};

/** A time the server gives back, in milliseconds. */
function msOf(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value / 1_000_000n) : Number(value);
}

describe.skipIf(host === undefined)('InfluxDB server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-influx',
    target: 'InfluxDB 3 Core (influxdb:3-core)',
    kind: 'container',
  });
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

/** An error of a gRPC call of the query API, with its status name. */
const grpcOf = (code: string): Error => Object.assign(new Error('flight'), { code });

describe('setup and error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  const options = { host: 'http://127.0.0.1:1', database: 'metrics', token: 'x' };

  /**
   * Loads the InfluxDB client the driver maps the errors of: it is loaded when a connection opens,
   * and its errors come only from a loaded library.
   */
  const loadLibrary = async (): Promise<void> => {
    const loader = TimeseriesInflux.create('loader').configure(options).attach();
    await assert.rejects(loader.connect(), TimeseriesUnavailableError);
  };

  test('[timeseries-t79] the database is required', () => {
    assert.throws(
      () =>
        TimeseriesInflux.create().configure({ host: 'http://localhost:1', database: '' }).attach(),
      DeveloperError,
    );
  });

  test('[timeseries-t80] maps HTTP statuses of writes', async () => {
    await loadLibrary();
    const db = TimeseriesInflux.create().configure(options).attach();
    const http = (status: number): Error => new influxdb.HttpError(status, 'x');
    assert.ok(db.mapError(http(400)) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(http(401)) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(http(429)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(http(503)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(new influxdb.RequestTimedOutError()) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(http(504)) instanceof TimeseriesTimeoutError);
  });

  test('[timeseries-t81] maps gRPC codes of queries and socket errors', () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    const grpc = (code: string): Error => Object.assign(new Error('flight'), { code });
    assert.ok(db.mapError(grpc('INVALID_ARGUMENT')) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(grpc('UNAUTHENTICATED')) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(grpc('UNAVAILABLE')) instanceof TimeseriesUnavailableError);
    assert.ok(db.mapError(grpc('DEADLINE_EXCEEDED')) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(grpc('INTERNAL')) instanceof TimeseriesDatabaseError);
    assert.ok(
      db.mapError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) instanceof
        TimeseriesUnavailableError,
    );
  });

  test('[timeseries-t82] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[timeseries-t83] a server that answers with an error is never unavailable (dsr.10.1, dsr.10.2)', async () => {
    await loadLibrary();
    const db = TimeseriesInflux.create().configure(options).attach();
    const http = (status: number): Error => new influxdb.HttpError(status, 'x');
    // Busy or throttled: a quota, the connection stays up.
    assert.ok(db.mapError(http(503)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(http(429)) instanceof TimeseriesQuotaError);
    assert.ok(db.mapError(grpcOf('RESOURCE_EXHAUSTED')) instanceof TimeseriesQuotaError);
    // Any other failure of a server that answered.
    for (const status of [500, 502, 507]) {
      const error = db.mapError(http(status));
      assert.ok(error instanceof TimeseriesDatabaseError, String(status));
      assert.ok(!(error instanceof TimeseriesUnavailableError), String(status));
    }
  });

  test('[timeseries-t84] a query has a deadline of 60 s, within timeoutMs, so the server stops one the call gave up on; .native(...) changes it', async () => {
    const version = vi
      .spyOn(influxdb.InfluxDBClient.prototype, 'getServerVersion')
      .mockResolvedValue('3.0.0');
    try {
      /** The query deadline of the client a connection opens. */
      const deadlineOf = async (
        name: string,
        timeoutMs: number | undefined,
        native?: { queryTimeout: number },
      ): Promise<unknown> => {
        const setup = TimeseriesInflux.create(name).configure({ ...options, timeoutMs });
        const db = (native === undefined ? setup : setup.native(native)).attach();
        await db.connect();
        try {
          return (db.native as unknown as { _options: { queryTimeout?: number } })._options
            .queryTimeout;
        } finally {
          await db.close();
        }
      };
      assert.equal(await deadlineOf('default', undefined), 60_000);
      assert.equal(await deadlineOf('short', 5_000), 5_000);
      assert.equal(await deadlineOf('off', 0), 60_000);
      assert.equal(await deadlineOf('tuned', 5_000, { queryTimeout: 120_000 }), 120_000);
    } finally {
      version.mockRestore();
    }
  });

  test('[timeseries-t85] a socket error in the cause of a failed request is a broken connection', () => {
    const db = TimeseriesInflux.create().configure(options).attach();
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const failed = new TypeError('fetch failed', { cause });
    assert.ok(db.mapError(failed) instanceof TimeseriesUnavailableError);
  });
});

describe('config', () => {
  afterEach(() => {
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[timeseries-t86] the client variables are aliases of TIMESERIES_INFLUX_*', () => {
    for (const key of ['TIMESERIES_INFLUX_HOST', 'TIMESERIES_INFLUX_DATABASE']) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv('INFLUX_HOST', 'https://influx:8181');
    vi.stubEnv('INFLUX_DATABASE', 'metrics');
    vi.stubEnv('TIMESERIES_INFLUX_MAX_BATCH_POINTS', '100');
    const db = TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      host: 'https://influx:8181',
      database: 'metrics',
      maxBatchPoints: 100,
    });
  });

  test('[timeseries-t87] a missing config stops connect with the config error', async () => {
    for (const key of ['TIMESERIES_INFLUX_HOST', 'INFLUX_HOST']) {
      vi.stubEnv(key, undefined);
    }
    const db = TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await assert.rejects(db.connect(), ConfigLoadError);
  });
});

describe('hooks', () => {
  const key = { id: 'k1', secret: 'hook-key' };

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

  test('[timeseries-t88] the token given in options reaches a hook as a digest, never in clear', async () => {
    const events: SourceOpened[] = [];
    timeseries.hook({ opened: (e) => void events.push(e) }, { digestKey: key });
    const db = TimeseriesInflux.create()
      .configure({ host: 'https://influx:8181', database: 'metrics', token: 'the-token' })
      .attach();
    await db.connect();
    await testTool.flush();
    testMatch.like(events[0], {
      area: 'timeseries',
      tech: 'influx',
      name: 'main',
      given: 'options',
      fields: { host: 'https://influx:8181', database: 'metrics' },
    });
    testMatch.same(events[0]?.fields['token'], sourceHookTool.digest('the-token', key));
    assert.ok(!JSON.stringify(events).includes('the-token'));
    await db.close();
  });

  test('[timeseries-t89] a hook without a key leaves the secret out and names it in omitted', async () => {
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
      .configure({ host: 'https://influx:8181', database: 'metrics', token: 'the-token' })
      .attach();
    await db.connect();
    await testTool.flush();
    testMatch.like(sent[0], { omitted: ['token'] });
    assert.ok(!JSON.stringify(sent).includes('the-token'));
    await db.close();
  });
});

describe('sealed fields', () => {
  test('[timeseries-t90] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesInfluxConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, ['database', 'host', 'insecure', 'token']);
  });
});

describe.skipIf(host === undefined)('retention and downsampling', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-influx',
    target: 'InfluxDB 3 Core (influxdb:3-core)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  /** The retention period of a database in nanoseconds; `undefined` for none. */
  async function retentionOf(database: string): Promise<number | undefined> {
    const q = `SELECT retention_period_ns FROM system.databases WHERE database_name = '${database}'`;
    const answer = await fetch(
      `${server.host}/api/v3/query_sql?db=_internal&format=json&q=${encodeURIComponent(q)}`,
      { headers: { authorization: `Bearer ${server.token}` } },
    );
    const rows = (await answer.json()) as { retention_period_ns?: number }[];
    return rows[0]?.retention_period_ns;
  }

  test('[timeseries-t194] sets the retention of the database, makes a database not written yet, and 0 removes it', async () => {
    const database = `leyyo_policy_${String(Date.now())}`;
    const db = TimeseriesInflux.create()
      .configure({ ...server, database })
      .native({ authScheme: 'Bearer' })
      .attach();
    await db.connect();
    try {
      await db.$leyyo.retain({ keepMs: 30 * 86_400_000 });
      assert.equal(await retentionOf(database), 30 * 86_400_000 * 1_000_000);
      await db.$leyyo.retain({ keepMs: 7 * 86_400_000 });
      assert.equal(await retentionOf(database), 7 * 86_400_000 * 1_000_000);
      await db.$leyyo.retain({ keepMs: 0 });
      assert.equal(await retentionOf(database), undefined);
    } finally {
      await db.close();
      await fetch(`${server.host}/api/v3/configure/database?db=${database}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${server.token}` },
      });
    }
  });

  test('[timeseries-t195] a measurement, milliseconds and downsampling are refused with a developer error', async () => {
    const db = TimeseriesInflux.create()
      .configure(server)
      .native({ authScheme: 'Bearer' })
      .attach();
    await db.connect();
    const codes: string[] = [];
    for (const call of [
      () => db.$leyyo.retain({ measurement: 'cpu', keepMs: 86_400_000 }),
      () => db.$leyyo.retain({ keepMs: 1500 }),
      () =>
        db.$leyyo.downsample({
          measurement: 'cpu',
          into: 'cpu_1h',
          fields: ['usage'],
          fn: 'avg',
          everyMs: 3_600_000,
          tags: 'all',
        }),
    ]) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof DeveloperError);
      codes.push(e.code);
    }
    testMatch.same(codes, [
      'leyyo.timeseries.retention-scope',
      'leyyo.timeseries.invalid-policy',
      'leyyo.timeseries.no-downsampling',
    ]);
    await db.close();
  });
});
