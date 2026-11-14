import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, connections, Injectable, ServiceUnavailableError } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  InjectTimeseries,
  TimeseriesAuthenticationError,
  TimeseriesHost,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
  timeseries,
  type TimeseriesBase,
} from '@leyyo/timeseries';
import { fakeLibraryError, FakeTimeseries } from './fake.ts';

afterEach(() => {
  vi.useRealTimers();
  connections.$testReset();
  timeseries.$testReset();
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

  it('[5.1.2] an optional connection that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeTimeseries.create('cache').configure({}).optional().attach();
    cache.failOpen = fakeLibraryError('unavailable', 'refused');
    const host = new TimeseriesHost();
    await host.connect();
    expect((await health.check()).components['timeseries-cache']).toMatchObject({
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await expect(cache.query('SELECT 1')).rejects.toBeInstanceOf(TimeseriesUnavailableError);
    cache.failOpen = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(connections.find('timeseries', 'cache')?.isUp).toBe(true);
    await cache.query('SELECT 1');
    await host.close();
  });

  it('[5.1.3] a required connection that cannot open stops the start', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = FakeTimeseries.create('main').configure({}).attach();
    main.failOpen = fakeLibraryError('unavailable', 'refused');
    await expect(new TimeseriesHost().connect()).rejects.toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[5.1.4] the classes that inject a connection are its users', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    FakeTimeseries.create('sensors').configure({}).attach();
    @Injectable()
    class SensorRepo {
      @InjectTimeseries('sensors') accessor db!: TimeseriesBase;
    }
    const host = new TimeseriesHost();
    await host.connect();
    expect(new SensorRepo().db.name).toBe('sensors');
    expect((await health.check()).components['timeseries-sensors']).toMatchObject({
      required: true,
      usedBy: ['SensorRepo'],
    });
    await host.close();
  });

  it('[5.1.5] refused credentials or a timed-out call fail that call only; the connection stays up', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FakeTimeseries.create('cache').configure({}).optional().attach();
    const host = new TimeseriesHost();
    await host.connect();
    cache.native.next = fakeLibraryError('auth', 'permission denied');
    const denied = await cache.query('SELECT 1').catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(denied).not.toBeInstanceOf(ServiceUnavailableError);
    cache.native.next = fakeLibraryError('timeout', 'statement timeout');
    const late = await cache.query('SELECT 1').catch((e: unknown) => e);
    expect(late).toBeInstanceOf(TimeseriesTimeoutError);
    expect((late as TimeseriesTimeoutError).params['$status']).toBe(504);
    expect(connections.find('timeseries', 'cache')?.isUp).toBe(true);
    cache.native.next = fakeLibraryError('unavailable', 'connection reset');
    await expect(cache.query('SELECT 1')).rejects.toBeInstanceOf(TimeseriesUnavailableError);
    expect(connections.find('timeseries', 'cache')?.isUp).toBe(false);
    await host.close();
  });
});
