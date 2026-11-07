import { attachGuard, DeveloperError } from '@leyyo/core';
import type { TimeseriesDatabase } from './database.ts';
import { timeseries, type TimeseriesPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const databasePool = timeseries as TimeseriesPoolImpl;

/** The options of `.timeseries(...)`, the same for every driver. */
export interface TimeseriesOptions {
  /** The most points `write` sends in one call; 5000 when missing. */
  readonly maxBatchPoints?: number;
}

/** Options a setup collects, by setup method; a driver adds its own methods'. */
export interface TimeseriesSetupOptions {
  /** The options of `.timeseries(...)`. */
  readonly timeseries?: TimeseriesOptions;
}

/** Creates the connection from the collected options; a driver passes a closure over its constructor. */
export type TimeseriesFactory<D extends TimeseriesDatabase, O extends TimeseriesSetupOptions> = (
  options: Readonly<O>,
  name: string | undefined,
) => D;

/**
 * The setup of a time series connection: `.timeseries(...)`, the driver's own methods,
 * `.attach()`. When the driver names required methods, exactly one of them must be called. Each
 * method is called at most once; a setup is attached once, and one never attached stops the start.
 */
export class TimeseriesSetup<D extends TimeseriesDatabase, O extends TimeseriesSetupOptions> {
  private readonly _name: string | undefined;
  private readonly _create: TimeseriesFactory<D, O>;
  private readonly _required: readonly (keyof O & string)[];
  private readonly _options: Partial<O> = {};
  private _isUsed = false;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's methods of
   * which exactly one must be called (`['influx']`); none when the driver has defaults for all.
   */
  constructor(
    name: string | undefined,
    create: TimeseriesFactory<D, O>,
    required: readonly (keyof O & string)[],
  ) {
    this._name = name;
    this._create = create;
    this._required = required;
    databasePool.track(this);
  }

  /**
   * The Leyyo options, the same for every driver; optional.
   * @throws {DeveloperError} `leyyo.timeseries.repeated-option`, `leyyo.timeseries.attached`.
   */
  timeseries(options: TimeseriesOptions): this {
    return this.set('timeseries', options);
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.timeseries.missing-options`
   * without a required method of the driver, `leyyo.timeseries.conflicting-options` with more than
   * one, `leyyo.timeseries.attached`, `leyyo.timeseries.duplicate-name` and the checks of the
   * connection.
   */
  attach(): D {
    this._assertOpen();
    const name = this._name ?? 'default';
    attachGuard.check({ kind: 'time series connection', name, owner: '@leyyo/timeseries' });
    if (this._required.length > 0) {
      const given = this._required.filter((k) => Object.hasOwn(this._options, k));
      if (given.length === 0) {
        throw new DeveloperError(
          'leyyo.timeseries.missing-options',
          'A time series setup needs the method of its driver before .attach()',
          { name, methods: this._required },
        );
      }
      if (given.length > 1) {
        throw new DeveloperError(
          'leyyo.timeseries.conflicting-options',
          'A time series setup takes only one of the methods of its driver',
          { name, methods: given },
        );
      }
    }
    this._isUsed = true;
    const database = this._create(this._options as O, this._name);
    databasePool.add(this, database);
    return database;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.timeseries.repeated-option`, `leyyo.timeseries.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.timeseries.repeated-option',
        `.${String(key)}() can be called once on a time series setup`,
        { method: String(key) },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.timeseries.attached',
        'This time series setup is already attached; create a new one',
      );
    }
  }
}
