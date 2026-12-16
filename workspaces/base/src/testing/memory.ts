import type { HookSet } from '@leyyo/core';
import {
  TimeseriesBase,
  TimeseriesSetup,
  type TimeseriesErrorClass,
  type TimeseriesOptions,
  type TimeseriesHook,
  type TimeseriesSettings,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesStampedPoint,
  type TimeseriesDownsampling,
  type TimeseriesRetention,
} from '@leyyo/timeseries';

/** What `MemoryStore.select` returns: the points of one measurement, filtered. */
export interface MemorySelect {
  /** The measurement. */
  readonly measurement: string;
  /** Tags the points must have, with these values. */
  readonly tags?: Readonly<Record<string, string>>;
  /** The first time, included. */
  readonly from?: Date;
  /** The last time, excluded. */
  readonly to?: Date;
}

/**
 * The points of memory time series connections. Connections given the same store
 * (`.memory({ store })`) see each other's points.
 */
export class MemoryStore {
  private readonly _points = new Map<string, TimeseriesStampedPoint>();
  private readonly _retentions = new Map<string, number>();
  private readonly _downsamplings = new Map<string, TimeseriesDownsampling>();

  /**
   * Keeps the retention of a measurement (`''` for the whole database); `0` forgets it. The memory
   * database only records it (`retentions()`): it drops no points.
   */
  retain(retention: TimeseriesRetention): void {
    const measurement = retention.measurement ?? '';
    if (retention.keepMs === 0) {
      this._retentions.delete(measurement);
    } else {
      this._retentions.set(measurement, retention.keepMs);
    }
  }

  /** The retentions kept, by measurement (`''` for the whole database). */
  retentions(): Readonly<Record<string, number>> {
    return Object.fromEntries(this._retentions);
  }

  /**
   * Keeps a downsampling rule, by its `into`; a rule into the same measurement replaces it. The
   * memory database only records it (`downsamplings()`): it makes no buckets.
   */
  downsample(rule: TimeseriesDownsampling): void {
    this._downsamplings.set(rule.into, { ...rule });
  }

  /** The downsampling rules kept, in the order they were first set. */
  downsamplings(): readonly TimeseriesDownsampling[] {
    return [...this._downsamplings.values()];
  }

  /**
   * Keeps points. A point of the same measurement, tags and time as one kept already is merged
   * into it, its fields winning, as InfluxDB does.
   */
  add(points: readonly TimeseriesStampedPoint[]): void {
    for (const point of points) {
      const key = this._keyOf(point);
      const kept = this._points.get(key);
      this._points.set(key, {
        measurement: point.measurement,
        tags: { ...point.tags },
        fields: { ...kept?.fields, ...point.fields },
        time: new Date(point.time.getTime()),
      });
    }
  }

  /** The points of a measurement that match the filter, ordered by time; copies. */
  select(filter: MemorySelect): TimeseriesStampedPoint[] {
    const from = filter.from?.getTime() ?? -Infinity;
    const to = filter.to?.getTime() ?? Infinity;
    const tags = Object.entries(filter.tags ?? {});
    return [...this._points.values()]
      .filter((p) => {
        const time = p.time.getTime();
        return (
          p.measurement === filter.measurement &&
          time >= from &&
          time < to &&
          tags.every(([k, v]) => p.tags?.[k] === v)
        );
      })
      .sort((a, b) => a.time.getTime() - b.time.getTime())
      .map((p) => ({
        measurement: p.measurement,
        tags: { ...p.tags },
        fields: { ...p.fields },
        time: new Date(p.time.getTime()),
      }));
  }

  /** The measurements that have points, in name order. */
  measurements(): string[] {
    return [...new Set([...this._points.values()].map((p) => p.measurement))].sort();
  }

  /** Forgets the points of one measurement, or of all when none is given. */
  clear(measurement?: string): void {
    if (measurement === undefined) {
      this._points.clear();
      return;
    }
    for (const [key, point] of this._points) {
      if (point.measurement === measurement) {
        this._points.delete(key);
      }
    }
  }

  /** The measurement, the tags in name order and the time. */
  private _keyOf(point: TimeseriesStampedPoint): string {
    const tags = Object.entries(point.tags ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`);
    return JSON.stringify([point.measurement, tags, point.time.getTime()]);
  }
}

/**
 * The options of a memory database. It opens at start unless `eager: false` (or `TIMESERIES_EAGER`)
 * says otherwise.
 */
export interface TimeseriesMemoryOptions extends TimeseriesOptions {
  /** The store of the points; a store of its own when missing. */
  readonly store?: MemoryStore | undefined;
}

/** The setup of `TimeseriesMemory`: `.configure(...)` with its options, `.attach()`. */
export class TimeseriesMemorySetup extends TimeseriesSetup<
  TimeseriesMemory,
  TimeseriesMemoryOptions
> {}

/**
 * A time series database in memory, for tests of code that writes points:
 * `TimeseriesMemory.create('metrics').configure({}).attach()`. It has no config:
 * `.configure(...)` takes only options. Points stay while the process runs, also across
 * `close` and `connect`; `ping` always answers. There are no text queries (`hasQuery` is
 * `false`); reads go through `range` or `native.select({ measurement, tags, from, to })`.
 */
export class TimeseriesMemory extends TimeseriesBase<MemoryStore, TimeseriesMemoryOptions> {
  /** Opens at start unless `eager: false` (or `TIMESERIES_EAGER`) says otherwise. */
  static override defaultEager = true;
  override readonly hasQuery: boolean = false;
  /** Keeps its records in the process, like its points. */
  protected override readonly keepsRecordsInProcess: boolean = true;
  private _store: MemoryStore | undefined;

  /** The setup of a memory time series database. */
  static create(name?: string): TimeseriesMemorySetup {
    return new TimeseriesMemorySetup(
      name,
      (settings, n, _library, hooks) => new TimeseriesMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesMemoryOptions, TimeseriesMemoryOptions>,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('memory', name, settings, undefined, hooks);
  }

  protected open(): Promise<MemoryStore> {
    // One store for the life of the connection, so points stay across close and connect.
    this._store ??= this.resolved().store ?? new MemoryStore();
    return Promise.resolve(this._store);
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected sendPing(): Promise<void> {
    return Promise.resolve();
  }

  /** Records the retention in the store (`MemoryStore.retentions`); drops nothing. */
  protected override applyRetention(
    native: MemoryStore,
    retention: TimeseriesRetention,
  ): Promise<void> {
    native.retain(retention);
    return Promise.resolve();
  }

  /** Records the rule in the store (`MemoryStore.downsamplings`); makes no buckets. */
  protected override applyDownsampling(
    native: MemoryStore,
    rule: TimeseriesDownsampling,
  ): Promise<void> {
    native.downsample(rule);
    return Promise.resolve();
  }

  protected append(native: MemoryStore, points: readonly TimeseriesStampedPoint[]): Promise<void> {
    native.add(points);
    return Promise.resolve();
  }

  protected fetch(native: MemoryStore, range: TimeseriesFieldRange): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const rows: TimeseriesRangeRow[] = [];
    const points = native.select({
      measurement: range.measurement,
      from: range.from,
      to: range.to,
      ...(range.where === undefined ? {} : { tags: range.where }),
    });
    for (const point of points) {
      const value = point.fields[range.field];
      // Only numbers are read; a boolean is 1 or 0, a string is left out.
      if (value === undefined || typeof value === 'string') {
        continue;
      }
      rows.push({
        time: point.time,
        tags: Object.fromEntries(groupBy.map((g) => [g, point.tags?.[g] ?? ''])),
        value: typeof value === 'boolean' ? (value ? 1 : 0) : Number(value),
      });
    }
    return Promise.resolve(rows);
  }

  protected run<R>(): Promise<TimeseriesResult<R>> {
    // hasQuery is false: the base never calls it.
    return Promise.resolve({ rows: [] });
  }

  protected errorClassOf(): TimeseriesErrorClass | undefined {
    return undefined;
  }
}
