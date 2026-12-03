import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, testResets } from '@leyyo/core';
import { testTool, type RecordingInfra } from '@leyyo/core/testing';
import { timeseries } from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { fakeLibraryError, FakeTimeseries } from './fake.ts';

afterEach(async () => {
  timeseries.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** How many measurements of `metric` carry these labels. */
function countOf(
  infra: RecordingInfra,
  metric: string,
  labels: Readonly<Record<string, string>>,
): number {
  const calls = infra.metrics.get(metric)?.calls ?? [];
  return calls.filter((c) => Object.entries(labels).every(([k, v]) => c.labels[k] === v)).length;
}

describe('metrics', () => {
  test('[timeseries-t76] operations are counted by how they ended and timed, per connection', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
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
    const ops = 'timeseries_operations_total';
    assert.equal(countOf(infra, ops, { connection: 'main', op: 'write', result: 'ok' }), 1);
    assert.equal(countOf(infra, ops, { connection: 'main', op: 'range', result: 'ok' }), 1);
    assert.equal(countOf(infra, ops, { connection: 'main', op: 'ping', result: 'ok' }), 1);
    assert.equal(countOf(infra, ops, { connection: 'broken', op: 'query', result: 'error' }), 1);
    assert.equal(
      countOf(infra, 'timeseries_operation_duration_seconds', { connection: 'main', op: 'write' }),
      1,
    );
    const labels = JSON.stringify(
      [...infra.metrics.values()].flatMap((m) => m.calls.map((c) => c.labels)),
    );
    assert.ok(!labels.includes('cpu'));
  });

  test('[timeseries-t181] measurements, tags and query text are never labels', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const memory = TimeseriesMemory.create('main').configure({}).attach();
    await memory.connect();
    const time = new Date(Date.UTC(2026, 0, 1));
    await memory.write([
      { measurement: 'disk-usage', tags: { region: 'north-east' }, fields: { value: 1 }, time },
    ]);
    await memory.range({
      measurement: 'disk-usage',
      field: 'value',
      where: { region: 'north-east' },
      from: time,
      to: new Date(time.getTime() + 1000),
    });
    const fake = FakeTimeseries.create('broken').configure({}).attach();
    await fake.connect();
    await fake.query('SELECT secret_column FROM sensors', { host: 'gateway-one' });
    fake.native.next = fakeLibraryError('query', 'syntax');
    await assert.rejects(fake.query('SELEC other_column'));
    const labels = [...infra.metrics.values()].flatMap((m) => m.calls.map((c) => c.labels));
    assert.ok(labels.length >= 4);
    const values = labels.flatMap((l) => [...Object.keys(l), ...Object.values(l)]);
    for (const text of [
      'disk-usage',
      'region',
      'north-east',
      'secret_column',
      'other_column',
      'gateway-one',
    ]) {
      assert.ok(!values.some((v) => v.includes(text)), text);
    }
    for (const l of labels) {
      for (const key of Object.keys(l)) {
        assert.ok(['connection', 'op', 'result'].includes(key), key);
      }
    }
  });
});
