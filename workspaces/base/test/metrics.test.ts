import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MetricsService } from '@leyyo/app-infra';
import { timeseries, timeseriesMetrics } from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { fakeLibraryError, FakeTimeseries } from './fake.ts';

afterEach(() => {
  timeseriesMetrics.$testReset();
  timeseries.$testReset();
  config.$testReset();
});

describe('[8.1] metrics', () => {
  test('[8.1.1] operations are counted by how they ended and timed, per connection', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    timeseriesMetrics.attach(service);
    timeseriesMetrics.attach(service);
    const memory = TimeseriesMemory.create('main').configure({}).attach();
    await memory.connect();
    const time = new Date(Date.UTC(2026, 0, 1));
    await memory.write([{ measurement: 'cpu', fields: { value: 1 }, time }]);
    await memory.range({
      measurement: 'cpu',
      field: 'value',
      from: time,
      to: new Date(time.getTime() + 1000),
    });
    await memory.ping();
    const fake = FakeTimeseries.create('broken').configure({}).attach();
    await fake.connect();
    fake.native.next = fakeLibraryError('query', 'syntax');
    await assert.rejects(fake.query('SELEC 1'));
    const text = await service.render();
    assert.ok(
      text.includes('timeseries_operations_total{connection="main",op="write",result="ok"} 1'),
    );
    assert.ok(
      text.includes('timeseries_operations_total{connection="main",op="range",result="ok"} 1'),
    );
    assert.ok(
      text.includes('timeseries_operations_total{connection="main",op="ping",result="ok"} 1'),
    );
    assert.ok(
      text.includes('timeseries_operations_total{connection="broken",op="query",result="error"} 1'),
    );
    assert.ok(
      text.includes('timeseries_operation_duration_seconds_count{connection="main",op="write"} 1'),
    );
    assert.ok(!text.includes('measurement'));
  });
});
