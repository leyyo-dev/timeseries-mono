import {
  TimeseriesDatabase,
  TimeseriesSetup,
  type TimeseriesErrorClass,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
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

/** The options of `.memory(...)`. */
export interface MemoryTimeseriesOptions {
  /** The store of the points; a store of its own when missing. */
  readonly store?: MemoryStore;
}

/** Options a memory setup collects, by setup method. */
export interface MemoryTimeseriesSetupOptions extends TimeseriesSetupOptions {
  readonly memory?: MemoryTimeseriesOptions;
}

/** The setup of `MemoryTimeseries`: `.memory(...)`, `.timeseries(...)`, `.attach()`; all optional. */
export class MemoryTimeseriesSetup extends TimeseriesSetup<
  MemoryTimeseries,
  MemoryTimeseriesSetupOptions
> {
  /** Where the points are kept. */
  memory(options: MemoryTimeseriesOptions): this {
    return this.set('memory', options);
  }
}

/**
 * A time series database in memory, for tests of code that writes points:
 * `MemoryTimeseries.create('metrics').attach()`. Points stay while the process runs, also across
 * `close` and `connect`; `ping` always answers. There are no text queries (`hasQuery` is
 * `false`); reads go through `range` or `native.select({ measurement, tags, from, to })`.
 */
export class MemoryTimeseries extends TimeseriesDatabase<MemoryStore> {
  override readonly hasQuery: boolean = false;
  private readonly _store: MemoryStore;

  /** The setup of a memory time series database. */
  static create(name?: string): MemoryTimeseriesSetup {
    return new MemoryTimeseriesSetup(name, (o, n) => new MemoryTimeseries(n, o), []);
  }

  protected constructor(name: string | undefined, options: Readonly<MemoryTimeseriesSetupOptions>) {
    super('memory', name, options.timeseries);
    this._store = options.memory?.store ?? new MemoryStore();
  }

  protected open(): Promise<MemoryStore> {
    return Promise.resolve(this._store);
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected sendPing(): Promise<void> {
    return Promise.resolve();
  }

  protected append(native: MemoryStore, points: readonly TimeseriesStampedPoint[]): Promise<void> {
    native.add(points);
    return Promise.resolve();
  }

  protected fetch(native: MemoryStore, range: TimeseriesRange): Promise<TimeseriesRangeRow[]> {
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
