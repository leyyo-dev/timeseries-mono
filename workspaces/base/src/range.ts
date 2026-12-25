import { DeveloperError } from '@leyyo/core';
import { TimeseriesAggregateItems, type TimeseriesAggregate } from './timeseries-aggregate.ts';

/** What `range` reads: one field of a measurement in a time range. */
export interface TimeseriesRange {
  /** The measurement. */
  readonly measurement: string;
  /**
   * The field, or several: only their numeric values are read (a `boolean` as `1` or `0`). Each
   * field gives its own series (`field` of the series), read in a query of its own, at once.
   */
  readonly field: string | readonly string[];
  /** The first time, included. */
  readonly from: Date;
  /** The last time, excluded. */
  readonly to: Date;
  /**
   * Tags the points must have, with these values. A name is a label name
   * (`[A-Za-z_][A-Za-z0-9_]*`), a value is never empty; a driver may refuse values with characters
   * its filter syntax reserves.
   */
  readonly where?: Readonly<Record<string, string>>;
  /**
   * Tags that split the points into series, one per combination of their values; names are label names
   * (`[A-Za-z_][A-Za-z0-9_]*`).
   */
  readonly groupBy?: readonly string[];
  /**
   * Buckets of `everyMs`, aligned to the epoch, each with one value of `fn`; the raw points when
   * missing. A bucket without points is left out, unless `fill` says what it holds.
   */
  readonly aggregate?: {
    readonly fn: TimeseriesAggregate;
    readonly everyMs: number;
    /**
     * The value of a bucket without points, from the bucket of `from` to the last one before
     * `to`: a number (`0` for counts), or `previous` for the value of the bucket before (buckets
     * before the first point stay out). Every bucket of the range counts toward `maxRows`.
     */
    readonly fill?: number | 'previous';
  };
  /** The most points of each series, the first ones in `order`; all when missing. */
  readonly limit?: number;
  /** The order of the points of each series: `asc` (oldest first, the default) or `desc`. */
  readonly order?: 'asc' | 'desc';
}

/** The range a driver reads: one field of it (`TimeseriesBase.fetch`). */
export type TimeseriesFieldRange = Omit<TimeseriesRange, 'field'> & { readonly field: string };

/** A point of a series `range` gives back. */
export interface TimeseriesSeriesPoint {
  /** The time of the point, or the start of its bucket. */
  readonly time: Date;
  /** The value. */
  readonly value: number;
}

/** A series `range` gives back. */
export interface TimeseriesSeries {
  /** The field of the points. */
  readonly field: string;
  /** The values of the `groupBy` tags (`''` for a missing tag); empty without `groupBy`. */
  readonly tags: Readonly<Record<string, string>>;
  /** The points, ordered by time. */
  readonly points: readonly TimeseriesSeriesPoint[];
}

/**
 * A row a driver reads for `range`: a raw point, or a bucket when the driver aggregates in the
 * database.
 */
export interface TimeseriesRangeRow {
  /** The time of the point, or the start of its bucket. */
  readonly time: Date;
  /** The values of the `groupBy` tags; `''` for a missing tag. */
  readonly tags: Readonly<Record<string, string>>;
  /** The value. */
  readonly value: number;
}

/**
 * The tag names `range` filters and groups by: a letter or `_`, then letters, digits and `_` (the
 * label names of Prometheus). Drivers put them into filters of their database (PromQL matchers,
 * RedisTimeSeries filters), so nothing else is allowed.
 */
const TAG_NAME_RULE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Checks a range and turns the rows of a driver into series; used by `TimeseriesBase`. */
export interface RangeTool {
  /**
   * Checks the range.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-range`.
   */
  check(connection: string, driver: string, range: TimeseriesRange): void;
  /**
   * The series of the rows: buckets of the aggregate when `isAggregated` is `false`, then one
   * series per combination of the `groupBy` tags, ordered by their values, points by time.
   * `undefined` when `fill` makes more than `maxPoints` points in all, after `limit`.
   */
  seriesOf(
    range: TimeseriesFieldRange,
    rows: readonly TimeseriesRangeRow[],
    isAggregated: boolean,
    maxPoints: number,
  ): TimeseriesSeries[] | undefined;
  /** The start of the bucket of a time, aligned to the epoch. */
  bucketOf(time: number, everyMs: number): number;
  /** How many buckets a range of an aggregate has, from the bucket of `from` up to `to`. */
  bucketCountOf(range: TimeseriesRange): number;
  /**
   * The buckets of raw rows, one row per bucket and set of tags: what a driver gives when it
   * aggregates some ranges in the database and must give buckets for the others too.
   */
  bucketRows(
    rows: readonly TimeseriesRangeRow[],
    fn: TimeseriesAggregate,
    everyMs: number,
  ): TimeseriesRangeRow[];
}

class RangeToolImpl implements RangeTool {
  check(connection: string, driver: string, range: TimeseriesRange): void {
    const problem = this._problemOf(range);
    if (problem !== undefined) {
      throw new DeveloperError('leyyo.timeseries.invalid-range', `A range ${problem}`, {
        connection,
        driver,
        measurement: range.measurement,
        field: range.field,
        hint: 'range(...) reads one numeric field of a measurement in [from, to): every driver needs both names, from before to, tag names in where and groupBy, values in where and a known aggregate with a bucket size.',
        fix: "Pass a complete range: range({ measurement: 'cpu', field: 'usage', from, to, where: { region: 'eu' }, groupBy: ['host'], aggregate: { fn: 'avg', everyMs: 60_000 } }).\nfrom < to; tag names in where and groupBy are [A-Za-z_][A-Za-z0-9_]*; a where value is not empty; fn is one of TimeseriesAggregateItems (avg, min, max, sum, count, first, last); everyMs is a positive integer; leave aggregate out for the raw points.",
      });
    }
  }

  seriesOf(
    range: TimeseriesFieldRange,
    rows: readonly TimeseriesRangeRow[],
    isAggregated: boolean,
    maxPoints: number,
  ): TimeseriesSeries[] | undefined {
    const groupBy = range.groupBy ?? [];
    const sorted = [...rows].sort((a, b) => a.time.getTime() - b.time.getTime());
    const groups = new Map<string, { tags: Record<string, string>; rows: TimeseriesRangeRow[] }>();
    for (const row of sorted) {
      const tags = Object.fromEntries(groupBy.map((g) => [g, row.tags[g] ?? '']));
      const key = JSON.stringify(groupBy.map((g) => tags[g]));
      const group = groups.get(key) ?? { tags, rows: [] };
      group.rows.push(row);
      groups.set(key, group);
    }
    const out: TimeseriesSeries[] = [];
    let total = 0;
    for (const [, g] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const points =
        range.aggregate === undefined || isAggregated
          ? g.rows.map((r) => ({ time: r.time, value: r.value }))
          : this._bucketsOf(g.rows, range.aggregate.fn, range.aggregate.everyMs);
      const filled = this._filled(range, points);
      const ordered = range.order === 'desc' ? filled.reverse() : filled;
      const cut = range.limit === undefined ? ordered : ordered.slice(0, range.limit);
      total += cut.length;
      // The rows are bounded already; the buckets `fill` adds multiply with the series.
      if (range.aggregate?.fill !== undefined && total > maxPoints) {
        return undefined;
      }
      out.push({ field: range.field, tags: g.tags, points: cut });
    }
    return out;
  }

  bucketOf(time: number, everyMs: number): number {
    return time - (((time % everyMs) + everyMs) % everyMs);
  }

  bucketCountOf(range: TimeseriesRange): number {
    const everyMs = range.aggregate?.everyMs ?? 1;
    const first = this.bucketOf(range.from.getTime(), everyMs);
    return Math.ceil((range.to.getTime() - first) / everyMs);
  }

  bucketRows(
    rows: readonly TimeseriesRangeRow[],
    fn: TimeseriesAggregate,
    everyMs: number,
  ): TimeseriesRangeRow[] {
    const sorted = [...rows].sort((a, b) => a.time.getTime() - b.time.getTime());
    const sets = new Map<
      string,
      { tags: TimeseriesRangeRow['tags']; rows: TimeseriesRangeRow[] }
    >();
    for (const row of sorted) {
      const key = JSON.stringify(Object.entries(row.tags).sort(([a], [b]) => (a < b ? -1 : 1)));
      const set = sets.get(key) ?? { tags: row.tags, rows: [] };
      set.rows.push(row);
      sets.set(key, set);
    }
    return [...sets.values()].flatMap((set) =>
      this._bucketsOf(set.rows, fn, everyMs).map((p) => ({ ...p, tags: set.tags })),
    );
  }

  /** The points of a series with the empty buckets of `fill`, oldest first. */
  private _filled(
    range: TimeseriesRange,
    points: readonly TimeseriesSeriesPoint[],
  ): TimeseriesSeriesPoint[] {
    const aggregate = range.aggregate;
    if (aggregate?.fill === undefined) {
      return [...points];
    }
    const { everyMs, fill } = aggregate;
    const byStart = new Map(points.map((p) => [p.time.getTime(), p.value]));
    const out: TimeseriesSeriesPoint[] = [];
    let previous: number | undefined;
    const end = range.to.getTime();
    for (let start = this.bucketOf(range.from.getTime(), everyMs); start < end; start += everyMs) {
      const value = byStart.get(start) ?? (fill === 'previous' ? previous : fill);
      if (value !== undefined) {
        out.push({ time: new Date(start), value });
        previous = value;
        if (range.order !== 'desc' && out.length === range.limit) {
          break;
        }
      }
    }
    return out;
  }

  /** The buckets of rows ordered by time. */
  private _bucketsOf(
    rows: readonly TimeseriesRangeRow[],
    fn: TimeseriesAggregate,
    everyMs: number,
  ): TimeseriesSeriesPoint[] {
    const buckets = new Map<number, number[]>();
    for (const row of rows) {
      const start = this.bucketOf(row.time.getTime(), everyMs);
      const values = buckets.get(start) ?? [];
      values.push(row.value);
      buckets.set(start, values);
    }
    return [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .map(([start, values]) => ({ time: new Date(start), value: this._valueOf(fn, values) }));
  }

  /** The value of an aggregate over the values of a bucket, in time order. */
  private _valueOf(fn: TimeseriesAggregate, values: readonly number[]): number {
    switch (fn) {
      case 'avg':
        return values.reduce((s, i) => s + i, 0) / values.length;
      case 'min':
        return Math.min(...values);
      case 'max':
        return Math.max(...values);
      case 'sum':
        return values.reduce((s, i) => s + i, 0);
      case 'count':
        return values.length;
      case 'first':
        return values[0] ?? Number.NaN;
      case 'last':
        return values[values.length - 1] ?? Number.NaN;
    }
  }

  /** What is wrong with a range, or `undefined`. */
  private _problemOf(range: TimeseriesRange): string | undefined {
    const fields: readonly string[] = typeof range.field === 'string' ? [range.field] : range.field;
    if (range.measurement === '' || fields.length === 0 || fields.some((f) => f === '')) {
      return 'needs a measurement and a field';
    }
    if (new Set(fields).size !== fields.length) {
      return 'reads each field once';
    }
    if (!(range.from.getTime() < range.to.getTime())) {
      return 'needs from before to';
    }
    if ((range.groupBy ?? []).some((g) => !TAG_NAME_RULE.test(g))) {
      return 'groups by tag names only';
    }
    const where = Object.entries(range.where ?? {});
    if (where.some(([k]) => !TAG_NAME_RULE.test(k))) {
      return 'filters by tag names only';
    }
    if (where.some(([, v]) => typeof v !== 'string' || v === '')) {
      return 'filters by tag values that are not empty';
    }
    if (range.limit !== undefined && !(Number.isInteger(range.limit) && range.limit > 0)) {
      return 'needs limit as a positive integer';
    }
    // A caller of plain JavaScript may pass any string.
    const order: unknown = range.order;
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      return 'needs order as asc or desc';
    }
    const aggregate = range.aggregate;
    if (aggregate === undefined) {
      return undefined;
    }
    const fill = aggregate.fill;
    if (fill !== undefined && fill !== 'previous' && !Number.isFinite(fill)) {
      return 'needs fill as a finite number or previous';
    }
    if (!(TimeseriesAggregateItems as readonly string[]).includes(aggregate.fn)) {
      return 'has an unknown aggregate';
    }
    return Number.isInteger(aggregate.everyMs) && aggregate.everyMs > 0
      ? undefined
      : 'needs everyMs as a positive integer';
  }
}

/** Checks ranges and builds series; internal to the package. */
export const rangeTool: RangeTool = new RangeToolImpl();
