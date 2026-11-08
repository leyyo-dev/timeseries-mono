import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import { TimeseriesHost, timeseries, timeseriesMetrics } from '@leyyo/timeseries';
import { FakeTimeseries } from './fake.ts';

afterEach(() => {
  timeseries.$testReset();
  timeseriesMetrics.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[5.1] health checks', () => {
  it('[5.1.1] every connection gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeTimeseries.create('main').configure({}).attach();
    const host = new TimeseriesHost();
    await host.connect();
    expect((await health.check()).components['timeseries-main']).toMatchObject({
      status: 'UP',
      critical: false,
    });
    await main.close();
    await expect(main.ping()).rejects.toThrow();
    await host.close();
  });
});
