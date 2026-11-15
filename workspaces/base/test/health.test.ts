import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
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
  test('[5.1.5] refused credentials or a timed-out call fail that call only; the connection stays up', async () => {
    config.load({ sources: [testTool.source()] });
    const cache = FakeTimeseries.create('cache').configure({}).optional().attach();
    const host = new TimeseriesHost();
    await host.connect();
    cache.native.next = fakeLibraryError('auth', 'permission denied');
    const denied = await testTool.rejectionOf(cache.query('SELECT 1'));
    assert.ok(denied instanceof TimeseriesAuthenticationError);
    assert.ok(!(denied instanceof ServiceUnavailableError));
    cache.native.next = fakeLibraryError('timeout', 'statement timeout');
    const late = await testTool.rejectionOf(cache.query('SELECT 1'));
    assert.ok(late instanceof TimeseriesTimeoutError);
    assert.equal(late.params['$status'], 504);
    assert.equal(connections.find('timeseries', 'cache')?.isUp, true);
    cache.native.next = fakeLibraryError('unavailable', 'connection reset');
    await assert.rejects(cache.query('SELECT 1'), TimeseriesUnavailableError);
    assert.equal(connections.find('timeseries', 'cache')?.isUp, false);
    await host.close();
  });
});
