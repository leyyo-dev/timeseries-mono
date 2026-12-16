import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { timeseries, type TimeseriesDownsampling } from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { FakeTimeseries } from './fake.ts';

/** A day in milliseconds. */
const DAY = 86_400_000;

/** A valid rule of the cpu readings of Velo's charging stations. */
const RULE: TimeseriesDownsampling = {
  measurement: 'cpu',
  into: 'cpu_1h',
  fields: ['usage'],
  fn: 'avg',
  everyMs: 3_600_000,
  tags: ['host'],
};

afterEach(() => {
  timeseries.$testReset();
});

describe('retention and downsampling', () => {
  test('[timeseries-t190] a driver without them refuses both with a developer error, before it opens', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    const retention = await testTool.rejectionOf(
      db.$leyyo.retain({ measurement: 'cpu', keepMs: DAY }),
    );
    assert.equal((retention as DeveloperError).code, 'leyyo.timeseries.no-retention');
    const downsampling = await testTool.rejectionOf(db.$leyyo.downsample(RULE));
    assert.equal((downsampling as DeveloperError).code, 'leyyo.timeseries.no-downsampling');
    assert.equal(db.isConnected, false);
  });

  test('[timeseries-t191] a wrong policy is refused before the driver gets it', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    const wrong: [string, Promise<void>][] = [
      ['keepMs', db.$leyyo.retain({ measurement: 'cpu', keepMs: -1 })],
      ['keepMs', db.$leyyo.retain({ measurement: 'cpu', keepMs: 1.5 })],
      ['measurement', db.$leyyo.retain({ measurement: '', keepMs: DAY })],
      ['into', db.$leyyo.downsample({ ...RULE, into: 'cpu' })],
      ['fields', db.$leyyo.downsample({ ...RULE, fields: [] })],
      ['fields', db.$leyyo.downsample({ ...RULE, fields: ['usage', 'usage'] })],
      ['fn', db.$leyyo.downsample({ ...RULE, fn: 'median' as 'avg' })],
      ['everyMs', db.$leyyo.downsample({ ...RULE, everyMs: 0 })],
      ['tags', db.$leyyo.downsample({ ...RULE, tags: ['host-name'] })],
      ['tags', db.$leyyo.downsample({ ...RULE, tags: 'some' as 'all' })],
      ['keepMs', db.$leyyo.downsample({ ...RULE, keepMs: -DAY })],
    ];
    for (const [option, call] of wrong) {
      const e = await testTool.rejectionOf(call);
      testMatch.like(e, { params: { option } });
      assert.equal((e as DeveloperError).code, 'leyyo.timeseries.invalid-policy', option);
    }
    testMatch.same(db.native.retentions(), {});
    testMatch.same(db.native.downsamplings(), []);
  });

  test('[timeseries-t205] the memory database records the policies; keepMs 0 forgets a retention, a rule replaces the one into the same measurement', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.$leyyo.retain({ measurement: 'cpu', keepMs: 30 * DAY });
    await db.$leyyo.retain({ keepMs: 7 * DAY });
    await db.$leyyo.downsample(RULE);
    await db.$leyyo.downsample({ ...RULE, fn: 'max' });
    testMatch.same(db.native.retentions(), { cpu: 30 * DAY, '': 7 * DAY });
    testMatch.same(db.native.downsamplings(), [{ ...RULE, fn: 'max' }]);
    await db.$leyyo.retain({ measurement: 'cpu', keepMs: 0 });
    testMatch.same(db.native.retentions(), { '': 7 * DAY });
  });
});
