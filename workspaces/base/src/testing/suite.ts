import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  type TimeseriesDatabase,
  type TimeseriesPoint,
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
   * Makes the measurement ready for points with a `host` tag and a float `value` field, for
   * databases that need a table or collection first.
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

  beforeAll(async () => {
    db = target.attach(`suite-${suffix.replace('_', '-')}`);
    await db.connect();
    await target.prepare?.(db, measurement);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db.isConnected) {
      await target.drop?.(db, measurement);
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
}
