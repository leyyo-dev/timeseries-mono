import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, connections, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  TimeseriesAuthenticationError,
  TimeseriesHost,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
  timeseries,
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
  it('[5.1.5] refused credentials or a timed-out call fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeTimeseries.create('cache').configure({}).optional().attach();
    const host = new TimeseriesHost();
    await host.connect();
    cache.native.next = fakeLibraryError('auth', 'permission denied');
    const denied = await testTool.rejectionOf(cache.query('SELECT 1'));
    expect(denied).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(denied).not.toBeInstanceOf(ServiceUnavailableError);
    cache.native.next = fakeLibraryError('timeout', 'statement timeout');
    const late = await testTool.rejectionOf(cache.query('SELECT 1'));
    expect(late).toBeInstanceOf(TimeseriesTimeoutError);
    expect((late as TimeseriesTimeoutError).params['$status']).toBe(504);
    expect(connections.find('timeseries', 'cache')?.isUp).toBe(true);
    cache.native.next = fakeLibraryError('unavailable', 'connection reset');
    await expect(cache.query('SELECT 1')).rejects.toBeInstanceOf(TimeseriesUnavailableError);
    expect(connections.find('timeseries', 'cache')?.isUp).toBe(false);
    await host.close();
  });
});
