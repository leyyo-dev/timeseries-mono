import { afterEach, describe, expect, it } from 'vitest';
import { timeseries } from '@leyyo/timeseries';
import { MemoryStore, TimeseriesMemory, timeseriesSuite } from '@leyyo/timeseries/testing';

// The memory database passes the suite every driver passes; its connections share one store, so
// the suite's second connection writes where the first one reads.
const shared = new MemoryStore();

describe('[6] memory database', () => {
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

describe('[7.1] select', () => {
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

  it('[7.1.1] filters by measurement, tags and a time range [from, to)', async () => {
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
    expect(picked.map((p) => p.fields)).toEqual([{ v: 1 }]);
    expect(db.native.measurements()).toEqual(['cpu', 'mem']);
  });

  it('[7.1.2] a point of the same series and time merges its fields, the later winning', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.write([at(1, 'a', { v: 1, w: 1 })]);
    await db.write([at(1, 'a', { v: 2 })]);
    expect(db.native.select({ measurement: 'cpu' }).map((p) => p.fields)).toEqual([{ v: 2, w: 1 }]);
  });

  it('[7.1.3] keeps the points across close and connect; ping always answers', async () => {
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.write([at(1, 'a', { v: 1 })]);
    await db.ping();
    await db.close();
    await db.connect();
    expect(db.native.select({ measurement: 'cpu' })).toHaveLength(1);
    db.native.clear();
    expect(db.native.measurements()).toEqual([]);
  });
});
