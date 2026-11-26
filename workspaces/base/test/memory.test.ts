import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { timeseries } from '@leyyo/timeseries';
import { MemoryStore, TimeseriesMemory } from '@leyyo/timeseries/testing';
import { timeseriesSuite } from '@leyyo/timeseries/testing/suite';

// The memory database passes the suite every driver passes; its connections share one store, so
// the suite's second connection writes where the first one reads.
const shared = new MemoryStore();

describe('memory database', () => {
  timeseriesSuite(6, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesMemory.create(name)
        .configure({ store: shared, ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach();
    },
    drop: (db, m) => {
      (db as TimeseriesMemory).native.clear(m);
      return Promise.resolve();
    },
    read: (db, m) =>
      Promise.resolve(
        (db as TimeseriesMemory).native.select({ measurement: m }).map((p) => ({
          time: p.time.getTime(),
          host: String(p.tags?.['host']),
          value: Number(p.fields['value']),
        })),
      ),
  });
});

describe('select', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  /** A point of `cpu` at the given second of 2026. */
  const at = (second: number, host: string, fields: Record<string, number>) => ({
    measurement: 'cpu',
    tags: { host, region: 'eu' },
    fields,
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  });

  test('[timeseries-t73] filters by measurement, tags and a time range [from, to)', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.write([
      at(1, 'a', { v: 1 }),
      at(2, 'b', { v: 2 }),
      at(3, 'a', { v: 3 }),
      { measurement: 'mem', fields: { v: 9 } },
    ]);
    const picked = db.native.select({
      measurement: 'cpu',
      tags: { host: 'a' },
      from: new Date(Date.UTC(2026, 0, 1, 0, 0, 1)),
      to: new Date(Date.UTC(2026, 0, 1, 0, 0, 3)),
    });
    testMatch.same(
      picked.map((p) => p.fields),
      [{ v: 1 }],
    );
    testMatch.same(db.native.measurements(), ['cpu', 'mem']);
  });

  test('[timeseries-t74] a point of the same series and time merges its fields, the later winning', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.write([at(1, 'a', { v: 1, w: 1 })]);
    await db.write([at(1, 'a', { v: 2 })]);
    testMatch.same(
      db.native.select({ measurement: 'cpu' }).map((p) => p.fields),
      [{ v: 2, w: 1 }],
    );
  });

  test('[timeseries-t75] keeps the points across close and connect; ping always answers', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.write([at(1, 'a', { v: 1 })]);
    await db.ping();
    await db.close();
    await db.connect();
    assert.equal(db.native.select({ measurement: 'cpu' }).length, 1);
    db.native.clear();
    testMatch.same(db.native.measurements(), []);
  });
});
