import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { timeseries } from '@leyyo/timeseries';
import { TIMESERIES_INFLUX_CONFIG, TimeseriesInflux } from '@leyyo/timeseries-influx';

afterEach(() => {
  timeseries.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

const OFF = { host: 'http://influx.internal:8181', database: 'metrics', token: 't' };

describe('transport policy (common-1660)', () => {
  test('[timeseries-t172] off loopback http:// or unverified TLS is refused at attach in production; verified https goes', () => {
    load('production');
    for (const [options, native] of [
      [OFF, {}],
      [
        { ...OFF, host: 'https://influx.internal:8181' },
        { transportOptions: { rejectUnauthorized: false } },
      ],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => TimeseriesInflux.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      timeseries.$testReset();
    }
    TimeseriesInflux.create()
      .configure({ ...OFF, host: 'https://influx.internal:8181' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[timeseries-t173] an exception with a reason is accepted in production, from the options or TIMESERIES_INFLUX_INSECURE_REASON', () => {
    load('production', {
      TIMESERIES_INFLUX_HOST: 'http://influx.internal:8181',
      TIMESERIES_INFLUX_DATABASE: 'metrics',
      TIMESERIES_INFLUX_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach();
    db.$leyyo.options();
    TimeseriesInflux.create('legacy')
      .configure({ ...OFF, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'influx', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'influx', name: 'legacy', hasCredentials: true },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        TimeseriesInflux.create('blank')
          .configure({ ...OFF, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[timeseries-t174] http:// on loopback is untouched, also in production', () => {
    load('production');
    for (const [index, host] of ['http://localhost:8181', 'http://127.0.0.1:8181'].entries()) {
      TimeseriesInflux.create(`local${String(index)}`)
        .configure({ ...OFF, host })
        .attach();
    }
    testMatch.same(transportPolicy.exceptions(), []);
  });
});
