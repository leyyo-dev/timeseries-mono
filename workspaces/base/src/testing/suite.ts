import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  type TimeseriesDatabase,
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
  readonly attach: (name: string, maxBatchPoints?: number) => TimeseriesDatabase;
  /**
   * Makes the measurement ready for points with the tags `host` and `region` and a float `value`
   * field, for databases that need a table or collection first.
   */
  readonly prepare?: (db: TimeseriesDatabase, measurement: string) => Promise<void>;
  /** Removes the measurement at the end. */
  readonly drop?: (db: TimeseriesDatabase, measurement: string) => Promise<void>;
  /** Every point of the measurement, ordered by time. */
  readonly read: (db: TimeseriesDatabase, measurement: string) => Promise<TimeseriesSuiteRow[]>;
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
export function timeseriesSuite(file: number, target: TimeseriesSuiteTarget): void {
  const n = String(file);
  const suffix = `${String(process.pid)}_${String(Date.now())}`;
  const measurement = `leyyo_suite_${suffix}`;
  const base = Date.UTC(2026, 0, 1);
  let db: TimeseriesDatabase;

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

  describe(`[${n}.1] write`, () => {
    it(
      `[${n}.1.1] writes points and reads them back`,
      async () => {
        await db.write([point(1, 'a', 1.5), point(2, 'b', 2.5), point(3, 'a', 3.5)]);
        expect(await readAtLeast(3)).toEqual([
          { time: base + 1000, host: 'a', value: 1.5 },
          { time: base + 2000, host: 'b', value: 2.5 },
          { time: base + 3000, host: 'a', value: 3.5 },
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(`[${n}.1.2] does nothing for no points`, async () => {
      await db.write([]);
      expect(await target.read(db, measurement)).toHaveLength(3);
    });

    it(
      `[${n}.1.3] a point without a time gets the time of the write`,
      async () => {
        const before = Date.now();
        await db.write([{ measurement, tags: { host: 'c' }, fields: { value: 4 } }]);
        const rows = await readAtLeast(4);
        const added = rows.find((r) => r.host === 'c');
        expect(added?.value).toBe(4);
        expect(added?.time).toBeGreaterThanOrEqual(before - 1000);
        expect(added?.time).toBeLessThanOrEqual(Date.now() + 1000);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      `[${n}.1.4] writes in batches of maxBatchPoints`,
      async () => {
        const batched = target.attach(`suite-${suffix.replace('_', '-')}-batched`, 2);
        await batched.connect();
        try {
          await batched.write([10, 11, 12, 13, 14].map((s) => point(s, 'd', s)));
        } finally {
          await batched.close();
        }
        const rows = await readAtLeast(9);
        expect(rows.filter((r) => r.host === 'd').map((r) => r.value)).toEqual([
          10, 11, 12, 13, 14,
        ]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe(`[${n}.2] query`, () => {
    it(`[${n}.2.1] a wrong query is TimeseriesQueryError; without queries a DeveloperError`, async () => {
      if (!db.hasQuery) {
        await expect(db.query('SELECT 1')).rejects.toThrow(DeveloperError);
        return;
      }
      const error = await db.query(target.wrongQuery?.(measurement) ?? 'SELEC 1').then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(TimeseriesQueryError);
      expect((error as TimeseriesQueryError).params).toMatchObject({
        database: db.name,
        op: 'query',
      });
    });
  });

  describe(`[${n}.3] connection`, () => {
    it(`[${n}.3.1] gives the native client while open`, () => {
      expect(db.isConnected).toBe(true);
      expect(db.native).toBeDefined();
    });

    it(`[${n}.3.2] a closed connection writes nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix.replace('_', '-')}-closed`);
      await other.connect();
      await other.close();
      expect(other.isConnected).toBe(false);
      await expect(other.write([point(20, 'e', 1)])).rejects.toThrow(TimeseriesUnavailableError);
      expect(() => other.native).toThrow(DeveloperError);
    });
  });

  describe(`[${n}.4] range`, () => {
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
      await rangeAtLeast({ from: at(0), to: at(10) }, 6);
    }, TEST_TIMEOUT_MS);

    it(`[${n}.4.1] reads raw points of one tag in [from, to), as one series`, async () => {
      const series = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(6),
        where: { host: 'a' },
      });
      expect(shapeOf(series)).toEqual([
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

    it(`[${n}.4.2] splits raw points into series by the groupBy tags`, async () => {
      const series = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(10),
        groupBy: ['host'],
      });
      expect(shapeOf(series)).toEqual([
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

    it(`[${n}.4.3] aggregates buckets of everyMs per series, every function`, async () => {
      const valuesOf = async (fn: TimeseriesAggregate): Promise<number[][]> => {
        const series = await db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          groupBy: ['host'],
          aggregate: { fn, everyMs: 5000 },
        });
        expect(series.map((s) => s.tags)).toEqual([{ host: 'a' }, { host: 'b' }]);
        expect(series[0]?.points.map((p) => (p.time.getTime() - base) / 1000)).toEqual([0, 5]);
        return series.map((s) => s.points.map((p) => p.value));
      };
      expect(await valuesOf('avg')).toEqual([
        [1.5, 3.5],
        [10, 20],
      ]);
      expect(await valuesOf('min')).toEqual([
        [1, 3],
        [10, 20],
      ]);
      expect(await valuesOf('max')).toEqual([
        [2, 4],
        [10, 20],
      ]);
      expect(await valuesOf('sum')).toEqual([
        [3, 7],
        [10, 20],
      ]);
      expect(await valuesOf('count')).toEqual([
        [2, 2],
        [1, 1],
      ]);
      expect(await valuesOf('first')).toEqual([
        [1, 3],
        [10, 20],
      ]);
      expect(await valuesOf('last')).toEqual([
        [2, 4],
        [10, 20],
      ]);
    });

    it(`[${n}.4.4] aggregates across series without groupBy; filters by a tag`, async () => {
      const all = await db.range({
        measurement: ranged,
        field: 'value',
        from: at(0),
        to: at(10),
        aggregate: { fn: 'avg', everyMs: 5000 },
      });
      expect(shapeOf(all)).toEqual([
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
      expect(shapeOf(us)).toEqual([[{}, [[0, 2]]]]);
    });

    it(`[${n}.4.5] gives no series for a range without points`, async () => {
      expect(
        await db.range({ measurement: ranged, field: 'value', from: at(100), to: at(200) }),
      ).toEqual([]);
    });

    it(`[${n}.4.6] refuses a wrong range`, async () => {
      await expect(
        db.range({ measurement: ranged, field: 'value', from: at(10), to: at(0) }),
      ).rejects.toThrow(DeveloperError);
      await expect(
        db.range({
          measurement: ranged,
          field: 'value',
          from: at(0),
          to: at(10),
          aggregate: { fn: 'avg', everyMs: 0 },
        }),
      ).rejects.toThrow(DeveloperError);
    });
  });
}
