import { BaseError, DeveloperError } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
} from './errors.ts';

/** The error classes of the package; `mapError` gives them back as they are. */
const OWN_ERRORS: readonly TimeseriesErrorClass[] = [
  TimeseriesUnavailableError,
  TimeseriesAuthenticationError,
  TimeseriesQuotaError,
  TimeseriesQueryError,
  TimeseriesDatabaseError,
];
import {
  rangeTool,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesSeries,
} from './range.ts';
import { timeseriesMetrics } from './metrics.ts';
import type { TimeseriesOptions } from './setup.ts';

/**
 * The value of a field. A `number` is written as a float, a `bigint` as a 64-bit integer, where
 * the database tells them apart.
 */
export type TimeseriesValue = number | bigint | string | boolean;

/** One point of a series, in the model of InfluxDB's line protocol. */
export interface TimeseriesPoint {
  /** What is measured: the table, the collection or the first part of a key. */
  readonly measurement: string;
  /** The labels that tell the series apart (`host`, `region`); always strings, indexed. */
  readonly tags?: Readonly<Record<string, string>>;
  /** The measured values; at least one. */
  readonly fields: Readonly<Record<string, TimeseriesValue>>;
  /** When it was measured; the time of `write` when missing. */
  readonly time?: Date;
}

/** A point as a driver gets it: its time is always set. */
export interface TimeseriesStampedPoint extends TimeseriesPoint {
  /** When it was measured. */
  readonly time: Date;
}

/**
 * The parameters of a query, written as the database writes them: an array for positional ones
 * (`$1`), an object for named ones (`$name`).
 */
export type TimeseriesParams = readonly unknown[] | Readonly<Record<string, unknown>>;

/** What `query` gives back, the same for every driver. */
export interface TimeseriesResult<R = Record<string, unknown>> {
  /** The rows as the library gives them. */
  readonly rows: R[];
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** The most points sent in one call when `.timeseries({ maxBatchPoints })` is not given. */
const MAX_BATCH_POINTS = 5000;

/**
 * A named connection to a time series database. Drivers extend it; the lifecycle opens it at
 * bootstrap and closes it at shutdown.
 */
export abstract class TimeseriesDatabase<N = unknown> {
  /** The name of the connection, unique among the time series connections of the process. */
  readonly name: string;
  /** The driver, e.g. `influx`. */
  readonly tech: string;
  /** Whether the database runs queries written as text; a driver whose database has none sets `false`. */
  readonly hasQuery: boolean = true;
  /**
   * Whether the driver's `fetch` aggregates in the database and gives buckets; otherwise it gives
   * raw points and the base aggregates them.
   */
  protected readonly hasNativeAggregation: boolean = false;
  private readonly _maxBatchPoints: number;
  private _native: N | undefined;

  /**
   * Takes the driver, the name and the options of `.timeseries(...)`.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-name`, `leyyo.timeseries.invalid-option`.
   */
  protected constructor(tech: string, name: string | undefined, options?: TimeseriesOptions) {
    const given = name ?? 'default';
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-name',
        'A time series connection name is kebab-case',
        { name: given },
      );
    }
    const max = options?.maxBatchPoints ?? MAX_BATCH_POINTS;
    if (!Number.isInteger(max) || max < 1) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-option',
        'maxBatchPoints is a positive integer',
        { name: given, option: 'maxBatchPoints' },
      );
    }
    this.tech = tech;
    this.name = given;
    this._maxBatchPoints = max;
  }

  /**
   * The client of the driver's library, for what Leyyo does not offer.
   * @throws {DeveloperError} `leyyo.timeseries.not-connected` before `connect`.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.not-connected',
        'The native client exists once the connection is open',
        { database: this.name },
      );
    }
    return this._native;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /**
   * Opens the connection; the lifecycle calls it at bootstrap. Does nothing when it is open.
   * @throws {TimeseriesUnavailableError} and the other error classes, mapped from the library's error.
   */
  async connect(): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    try {
      this._native = await this.open();
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed.
   * @throws {TimeseriesDatabaseError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    }
  }

  /**
   * Writes points, in batches of at most `maxBatchPoints`; a point without a time gets the time of
   * the call. Nothing for no points. Batches already written stay when a later one fails.
   * @throws {TimeseriesUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-point` for a point without a measurement or
   * fields.
   */
  async write(points: readonly TimeseriesPoint[]): Promise<void> {
    const native = this._openNative('write');
    if (points.length === 0) {
      return;
    }
    const now = new Date();
    const stamped = points.map((p, index): TimeseriesStampedPoint => {
      this._check(p, index);
      return p.time === undefined ? { ...p, time: now } : (p as TimeseriesStampedPoint);
    });
    await this._call('write', async () => {
      for (let start = 0; start < stamped.length; start += this._maxBatchPoints) {
        await this.append(native, stamped.slice(start, start + this._maxBatchPoints));
      }
    });
  }

  /**
   * Runs a query in the database's own language (SQL, InfluxQL) with its parameters.
   * @throws {DeveloperError} `leyyo.timeseries.no-query` when the database runs no text queries.
   * @throws {TimeseriesUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async query<R = Record<string, unknown>>(
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    if (!this.hasQuery) {
      throw new DeveloperError(
        'leyyo.timeseries.no-query',
        'This time series database runs no text queries; use its native client',
        { database: this.name, tech: this.tech },
      );
    }
    const native = this._openNative('query');
    return this._call('query', () => this.run<R>(native, text, params));
  }

  /**
   * Reads one field of a measurement in a time range, the same on every driver: the raw points or
   * buckets of an aggregate, filtered by tags, one series per combination of the `groupBy` tags.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-range`.
   * @throws {TimeseriesUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async range(range: TimeseriesRange): Promise<TimeseriesSeries[]> {
    rangeTool.check(this.name, range);
    const native = this._openNative('range');
    const rows = await this._call('range', () => this.fetch(native, range));
    return rangeTool.seriesOf(range, rows, this.hasNativeAggregation);
  }

  /**
   * The health check of the database: asks the server whether it answers.
   * @throws {TimeseriesUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    const native = this._openNative('ping');
    await this._call('ping', () => this.sendPing(native));
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of this package comes back as it is; so does another
   * error of the platform the driver does not map (a `DeveloperError`), while one it maps (an
   * error of `@leyyo/http`) becomes its class.
   */
  mapError(e: unknown, op = 'query'): BaseError {
    if (OWN_ERRORS.some((c) => e instanceof c)) {
      return e as BaseError;
    }
    const cls = this.errorClassOf(e);
    if (cls !== undefined) {
      return cls.from(e, { database: this.name, op });
    }
    return e instanceof BaseError
      ? e
      : TimeseriesDatabaseError.from(e, { database: this.name, op });
  }

  /** Creates the client of the library and checks that the database answers. */
  protected abstract open(): Promise<N>;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Asks the server whether it answers. */
  protected abstract sendPing(native: N): Promise<void>;
  /** Writes one batch of points; never called with none. */
  protected abstract append(native: N, points: readonly TimeseriesStampedPoint[]): Promise<void>;
  /** Runs one query; only called when `hasQuery` is `true`. */
  /**
   * The rows of a checked range: filtered by `where` and the time range, with the values of the
   * `groupBy` tags; buckets of the aggregate when `hasNativeAggregation` is `true`, raw points
   * otherwise.
   */
  protected abstract fetch(
    native: N,
    range: TimeseriesRange,
  ): Promise<readonly TimeseriesRangeRow[]>;
  protected abstract run<R>(
    native: N,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>>;
  /** The error class of a library error; `undefined` for `TimeseriesDatabaseError`. */
  protected abstract errorClassOf(e: unknown): TimeseriesErrorClass | undefined;

  /**
   * Runs an operation on the database: measures it (`timeseriesMetrics`) and maps its error.
   * @throws {BaseError} the error of the operation, mapped with `mapError`.
   */
  private async _call<T>(op: string, call: () => Promise<T>): Promise<T> {
    const startedAt = performance.now();
    try {
      const value = await call();
      timeseriesMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      return value;
    } catch (e) {
      timeseriesMetrics.measured(this.name, op, 'error', (performance.now() - startedAt) / 1000);
      throw this.mapError(e, op);
    }
  }

  /**
   * The native client of an open connection.
   * @throws {TimeseriesUnavailableError} when it is not open.
   */
  private _openNative(op: string): N {
    if (this._native === undefined) {
      throw new TimeseriesUnavailableError({ database: this.name, op });
    }
    return this._native;
  }

  /**
   * Checks that a point has a measurement and fields.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-point`.
   */
  private _check(point: TimeseriesPoint, index: number): void {
    if (point.measurement === '' || Object.keys(point.fields).length === 0) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-point',
        'A point needs a measurement and at least one field',
        { database: this.name, index, measurement: point.measurement },
      );
    }
  }
}
