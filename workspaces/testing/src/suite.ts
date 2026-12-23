import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  type TimeseriesBase,
  type TimeseriesPoint,
  type TimeseriesAggregate,
  type TimeseriesRange,
  type TimeseriesSeries,
} from '@leyyo/timeseries';

/** A point of the suite as the target reads it back. */
export interface TimeseriesSuiteRow {
  /** Its time, in milliseconds since the epoch. */
  readonly time: number;
  /** Its `host` tag. */
  readonly host: string;
  /** Its `value` field. */
  readonly value: number;
}

/** What the suite runs on. */
export interface TimeseriesSuiteTarget {
  /**
   * Creates an attached, unopened connection; the name is unique per call. `maxBatchPoints` goes
   * to `.timeseries(...)` when given.
   */
  readonly attach: (name: string, maxBatchPoints?: number) => TimeseriesBase;
  /**
   * Makes the measurement ready for points with the tags `host` and `region` and a float `value`
   * field, for databases that need a table or collection first.
   */
  readonly prepare?: (db: TimeseriesBase, measurement: string) => Promise<void>;
  /**
   * Makes the points written so far readable, for a database that shows them a moment after the
   * write and offers a call for tests to do it at once (VictoriaMetrics: `/internal/force_flush`).
   * The suite calls it after the points of the range tests are written, before its first range.
   */
  readonly settle?: (db: TimeseriesBase) => Promise<void>;
  /** Removes the measurement at the end. */
  readonly drop?: (db: TimeseriesBase, measurement: string) => Promise<void>;
  /** Every point of the measurement, ordered by time. */
  readonly read: (db: TimeseriesBase, measurement: string) => Promise<TimeseriesSuiteRow[]>;
  /** A query the database refuses as wrong; for a database with `hasQuery`. */
  readonly wrongQuery?: (measurement: string) => string;
}

/** How long the suite waits for written points to show up. */
const READ_WAIT_MS = 10_000;
/** The timeout of a test that waits for points. */
const TEST_TIMEOUT_MS = 30_000;

/**
 * The behaviour every time series driver must have: `timeseriesSuite(2, { attach, read })`. The
 * suite opens a connection, writes into a measurement of its own, drops it and closes the
 * connection at the end.
 */
export function timeseriesSuite(_file: number, target: TimeseriesSuiteTarget): void {
  const suffix = `${String(process.pid)}_${String(Date.now())}`;
  const measurement = `leyyo_suite_${suffix}`;
  const base = Date.UTC(2026, 0, 1);
  let db: TimeseriesBase;

  /** A point of the suite at `base + seconds`. */
  const point = (seconds: number, host: string, value: number): TimeseriesPoint => ({
    measurement,
    tags: { host },
    fields: { value },
    time: new Date(base + seconds * 1000),
  });

  /** The points of the measurement, once there are at least `count` (or the wait is over). */
  const readAtLeast = async (count: number): Promise<TimeseriesSuiteRow[]> => {
    const until = Date.now() + READ_WAIT_MS;
    for (;;) {
      const rows = await target.read(db, measurement);
      if (rows.length >= count || Date.now() > until) {
        return rows;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };

  /** The measurement of the range tests. */
  const ranged = `${measurement}_r`;

  /** The series of a range, once they hold at least `count` points (or the wait is over). */
  const rangeAtLeast = async (
    range: Omit<TimeseriesRange, 'measurement' | 'field'>,
    count: number,
  ): Promise<TimeseriesSeries[]> => {
    const until = Date.now() + READ_WAIT_MS;
    for (;;) {
      const series = await db.range({ measurement: ranged, field: 'value', ...range });
      const total = series.reduce((s, i) => s + i.points.length, 0);
      if (total >= count || Date.now() > until) {
        return series;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };

  /** A time `seconds` after the start of the suite's points. */
  const at = (seconds: number): Date => new Date(base + seconds * 1000);

  /** The series of a range as `[tags, [seconds, value][]]`, for short expectations. */
  const shapeOf = (series: readonly TimeseriesSeries[]) =>
    series.map((s) => [s.tags, s.points.map((p) => [(p.time.getTime() - base) / 1000, p.value])]);

  beforeAll(async () => {
    db = target.attach(`suite-${suffix.replace('_', '-')}`);
    await db.connect();
    await target.prepare?.(db, measurement);
    await target.prepare?.(db, ranged);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db.isConnected) {
      await target.drop?.(db, measurement);
      await target.drop?.(db, ranged);
      await db.close();
    }
  }, TEST_TIMEOUT_MS);

  describe(`write`, () => {
    test(
      `[timeseries-t18] writes points and reads them back`,
      async () => {
        await db.write([point(1, 'a', 1.5), point(2, 'b', 2.5), point(3, 'a', 3.5)]);
        testMatch.same(await readAtLeast(3), [
          { time: base + 1000, host: 'a', value: 1.5 },
          { time: base + 2000, host: 'b', value: 2.5 },
          { time: base + 3000, host: 'a', value: 3.5 },
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    test(`[timeseries-t19] does nothing for no points`, async () => {
      await db.write([]);
      assert.equal((await target.read(db, measurement)).length, 3);
    });

    test(
      `[timeseries-t20] a point without a time gets the time of the write`,
      async () => {
        const before = Date.now();
        await db.write([{ measurement, tags: { host: 'c' }, fields: { value: 4 } }]);
        const rows = await readAtLeast(4);
        const added = rows.find((r) => r.host === 'c');
        assert.equal(added?.value, 4);
        assert.ok(added.time >= before - 1000);
        assert.ok(added.time <= Date.now() + 1000);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `[timeseries-t21] writes in batches of maxBatchPoints`,
      async () => {
        const batched = target.attach(`suite-${suffix.replace('_', '-')}-batched`, 2);
        await batched.connect();
        try {
          await batched.write([10, 11, 12, 13, 14].map((s) => point(s, 'd', s)));
        } finally {
          await batched.close();
        }
        const rows = await readAtLeast(9);
        testMatch.same(
          rows.filter((r) => r.host === 'd').map((r) => r.value),
          [10, 11, 12, 13, 14],
        );
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe(`query`, () => {
    test(`[timeseries-t22] a wrong query is TimeseriesQueryError; without queries a DeveloperError`, async () => {
      if (!db.hasQuery) {
        await assert.rejects(db.query('SELECT 1'), DeveloperError);
        return;
      }
      const error = await db.query(target.wrongQuery?.(measurement) ?? 'SELEC 1').then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof TimeseriesQueryError);
      testMatch.like(error.params, {
        connection: db.name,
        driver: db.tech,
        op: 'query',
      });
    });
  });

  describe(`connection`, () => {
    test(`[timeseries-t23] gives the native client while open`, () => {
      assert.equal(db.isConnected, true);
      assert.notEqual(db.native, undefined);
    });

    test(`[timeseries-t24] a closed connection writes nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix.replace('_', '-')}-closed`);
      await other.connect();
      await other.close();
      assert.equal(other.isConnected, false);
      await assert.rejects(other.write([point(20, 'e', 1)]), TimeseriesUnavailableError);
      assert.throws(() => other.native, DeveloperError);
    });
  });

  describe(`range`, () => {
    // host a in eu: 1 at 0 s, 2 at 1 s, 3 at 5 s, 4 at 6 s; host b in us: 10 at 0 s, 20 at 7 s.
    beforeAll(async () => {
      const rangedPoint = (seconds: number, host: string, region: string, value: number) => ({
        measurement: ranged,
        tags: { host, region },
        fields: { value },
        time: at(seconds),
      });
      await db.write([
        rangedPoint(0, 'a', 'eu', 1),
        rangedPoint(1, 'a', 'eu', 2),
        rangedPoint(5, 'a', 'eu', 3),
        rangedPoint(6, 'a', 'eu', 4),
        rangedPoint(0, 'b', 'us', 10),
        rangedPoint(7, 'b', 'us', 20),
      ]);
      await target.settle?.(db);
      await rangeAtLeast({ from: at(0), to: at(10) }, 6);
    }, TEST_TIMEOUT_MS);

    test(`[timeseries-t25] reads raw points of one tag in [from, to), as one series`, async () => {
      const series = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(6),
        where: { host: 'a' },
      });
      testMatch.same(shapeOf(series), [
        [
          {},
          [
            [0, 1],
            [1, 2],
            [5, 3],
          ],
        ],
      ]);
    });

    test(`[timeseries-t26] splits raw points into series by the groupBy tags`, async () => {
      const series = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(10),
        groupBy: ['host'],
      });
      testMatch.same(shapeOf(series), [
        [
          { host: 'a' },
          [
            [0, 1],
            [1, 2],
            [5, 3],
            [6, 4],
          ],
        ],
        [
          { host: 'b' },
          [
            [0, 10],
            [7, 20],
          ],
        ],
      ]);
    });

    test(`[timeseries-t27] aggregates buckets of everyMs per series, every function`, async () => {
      const valuesOf = async (fn: TimeseriesAggregate): Promise<number[][]> => {
        const series = await db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          groupBy: ['host'],
          aggregate: { fn, everyMs: 5000 },
        });
        testMatch.same(
          series.map((s) => s.tags),
          [{ host: 'a' }, { host: 'b' }],
        );
        testMatch.same(
          series[0]?.points.map((p) => (p.time.getTime() - base) / 1000),
          [0, 5],
        );
        return series.map((s) => s.points.map((p) => p.value));
      };
      testMatch.same(await valuesOf('avg'), [
        [1.5, 3.5],
        [10, 20],
      ]);
      testMatch.same(await valuesOf('min'), [
        [1, 3],
        [10, 20],
      ]);
      testMatch.same(await valuesOf('max'), [
        [2, 4],
        [10, 20],
      ]);
      testMatch.same(await valuesOf('sum'), [
        [3, 7],
        [10, 20],
      ]);
      testMatch.same(await valuesOf('count'), [
        [2, 2],
        [1, 1],
      ]);
      testMatch.same(await valuesOf('first'), [
        [1, 3],
        [10, 20],
      ]);
      testMatch.same(await valuesOf('last'), [
        [2, 4],
        [10, 20],
      ]);
    });

    test(`[timeseries-t28] aggregates across series without groupBy; filters by a tag`, async () => {
      const all = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(10),
        aggregate: { fn: 'avg', everyMs: 5000 },
      });
      testMatch.same(shapeOf(all), [
        [
          {},
          [
            [0, 13 / 3],
            [5, 9],
          ],
        ],
      ]);
      const us = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(10),
        where: { region: 'us' },
        aggregate: { fn: 'count', everyMs: 10_000 },
      });
      testMatch.same(shapeOf(us), [[{}, [[0, 2]]]]);
    });

    test(`[timeseries-t185] fills the empty buckets with a number or the value before`, async () => {
      const filled = (fill: number | 'previous') =>
        db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          where: { host: 'a' },
          aggregate: { fn: 'avg', everyMs: 2000, fill },
        });
      testMatch.same(shapeOf(await filled(0)), [
        [
          {},
          [
            [0, 1.5],
            [2, 0],
            [4, 3],
            [6, 4],
            [8, 0],
          ],
        ],
      ]);
      testMatch.same(shapeOf(await filled('previous')), [
        [
          {},
          [
            [0, 1.5],
            [2, 1.5],
            [4, 3],
            [6, 4],
            [8, 4],
          ],
        ],
      ]);
    });

    test(`[timeseries-t186] cuts each series to limit points, oldest or newest first`, async () => {
      const cut = (order: 'asc' | 'desc') =>
        db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          groupBy: ['host'],
          limit: 2,
          order,
        });
      testMatch.same(shapeOf(await cut('asc')), [
        [
          { host: 'a' },
          [
            [0, 1],
            [1, 2],
          ],
        ],
        [
          { host: 'b' },
          [
            [0, 10],
            [7, 20],
          ],
        ],
      ]);
      testMatch.same(shapeOf(await cut('desc')), [
        [
          { host: 'a' },
          [
            [6, 4],
            [5, 3],
          ],
        ],
        [
          { host: 'b' },
          [
            [7, 20],
            [0, 10],
          ],
        ],
      ]);
      await assert.rejects(
        db.range({ measurement: ranged, field: 'value', from: at(0), to: at(10), limit: 0 }),
        DeveloperError,
      );
      await assert.rejects(
        db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          aggregate: { fn: 'avg', everyMs: 1000, fill: Number.NaN },
        }),
        DeveloperError,
      );
    });

    test(`[timeseries-t29] gives no series for a range without points`, async () => {
      testMatch.same(
        await db.range({ measurement: ranged, field: 'value', from: at(100), to: at(200) }),
        [],
      );
    });

    test(`[timeseries-t30] refuses a wrong range`, async () => {
      await assert.rejects(
        db.range({ measurement: ranged, field: 'value', from: at(10), to: at(0) }),
        DeveloperError,
      );
      await assert.rejects(
        db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          aggregate: { fn: 'avg', everyMs: 0 },
        }),
        DeveloperError,
      );
    });
  });

  describe(`records`, () => {
    // The lease and the history of a migration of Velo's battery readings, under keys of this run.
    const key = (name: string): string => `suite:${suffix}:${name}`;
    /** A test of a database whose records are of the given kind; skipped on the others. */
    const ofKind =
      (kind: 'atomic' | 'plain' | 'none') =>
      (title: string, body: () => Promise<void>): void => {
        test(title, async (context) => {
          const has = db.hasRecords ? 'atomic' : db.hasPlainRecords ? 'plain' : 'none';
          if (has !== kind) {
            context.skip(`the database keeps ${has} records`);
          }
          await body();
        });
      };

    ofKind('atomic')(
      `[timeseries-t31] a missing record is written once; a second taker is refused`,
      async () => {
        const lease = key('lease-1');
        assert.equal(await db.getRecord(lease), undefined);
        assert.equal(await db.setRecordIf(lease, undefined, 'pod-a'), true);
        assert.equal(await db.setRecordIf(lease, undefined, 'pod-b'), false);
        assert.equal(await db.getRecord(lease), 'pod-a');
        assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), true);
      },
    );

    ofKind('atomic')(
      `[timeseries-t32] a record is written from the value read; a stale value is refused`,
      async () => {
        const lease = key('lease-2');
        await db.setRecordIf(lease, undefined, 'pod-a|100');
        assert.equal(await db.setRecordIf(lease, 'pod-a|100', 'pod-b|200'), true);
        assert.equal(await db.setRecordIf(lease, 'pod-a|100', 'pod-c|300'), false);
        assert.equal(await db.getRecord(lease), 'pod-b|200');
        assert.equal(await db.setRecordIf(lease, 'pod-b|200', undefined), true);
      },
    );

    ofKind('atomic')(
      `[timeseries-t33] a record is removed only while it holds the value`,
      async () => {
        const lease = key('lease-3');
        await db.setRecordIf(lease, undefined, 'pod-a');
        assert.equal(await db.setRecordIf(lease, 'pod-b', undefined), false);
        assert.equal(await db.getRecord(lease), 'pod-a');
        assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), true);
        assert.equal(await db.getRecord(lease), undefined);
        assert.equal(await db.setRecordIf(lease, 'pod-a', undefined), false);
        assert.equal(await db.setRecordIf(lease, undefined, 'pod-c'), true);
        assert.equal(await db.getRecord(lease), 'pod-c');
        await db.setRecordIf(lease, 'pod-c', undefined);
      },
    );

    ofKind('atomic')(`[timeseries-t34] of many takers at once, one wins`, async () => {
      const lease = key('lease-4');
      const won = await Promise.all(
        ['pod-a', 'pod-b', 'pod-c', 'pod-d'].map((pod) => db.setRecordIf(lease, undefined, pod)),
      );
      assert.equal(won.filter((w) => w).length, 1);
      const holder = await db.getRecord(lease);
      assert.ok(holder !== undefined);
      await db.setRecordIf(lease, holder, undefined);
    });

    ofKind('plain')(
      `[timeseries-t35] a plain record is written and read back, the last write kept; no compare-and-set`,
      async () => {
        const history = key('history-5');
        assert.equal(await db.getRecord(history), undefined);
        await db.setRecord(history, '{"migration:1":{}}');
        await db.setRecord(history, '{"migration:1":{},"migration:2":{}}');
        assert.equal(await db.getRecord(history), '{"migration:1":{},"migration:2":{}}');
        await assert.rejects(
          db.setRecordIf(key('lease-5'), undefined, 'pod-a'),
          (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.timeseries.no-records',
        );
      },
    );

    ofKind('none')(`[timeseries-t36] a database without records refuses them`, async () => {
      await assert.rejects(
        db.getRecord(key('history-6')),
        (e: unknown) => e instanceof DeveloperError && e.code === 'leyyo.timeseries.no-records',
      );
    });

    test(`[timeseries-t37] a key that is no plain text is a developer error`, async (context) => {
      if (!db.hasPlainRecords) {
        context.skip('the database keeps no records');
      }
      await assert.rejects(
        db.getRecord('lease 1'),
        (e: unknown) =>
          e instanceof DeveloperError && e.code === 'leyyo.timeseries.invalid-record-key',
      );
    });
  });
}
