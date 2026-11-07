import { DeveloperError, stereotypes } from '@leyyo/core';
import type { TimeseriesDatabase } from './database.ts';

declare module '@leyyo/core' {
  interface StereotypeMap {
    timeseries: true;
  }
}

// The registry is global and tests load the package again, so it is defined once.
if (!stereotypes.has('timeseries')) {
  stereotypes.define('timeseries', {
    description: 'A connection to a time series database; the driver is its sub-kind',
  });
}

/**
 * A class of time series connections, abstract ones included. Only its prototype and name are
 * needed, so classes with a protected constructor (every driver) fit too.
 */
export interface TimeseriesDatabaseClass<D extends TimeseriesDatabase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The time series connections of the process, by name. */
export interface TimeseriesPool {
  /**
   * The connection of the name (`default` when none is given).
   * @throws {DeveloperError} `leyyo.timeseries.not-found` when there is none.
   */
  get(name?: string): TimeseriesDatabase;
  /**
   * The connection of the name, typed by its class (`default` when no name is given).
   * @throws {DeveloperError} `leyyo.timeseries.not-found` when there is none,
   * `leyyo.timeseries.wrong-class` when it is of another class.
   */
  get<D extends TimeseriesDatabase>(cls: TimeseriesDatabaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): TimeseriesDatabase | undefined;
  /** Every connection, in the order they were attached. */
  list(): TimeseriesDatabase[];
  /** Only for tests: forgets every connection and setup without closing them. */
  $testReset(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class TimeseriesPoolImpl implements TimeseriesPool {
  private readonly _databases = new Map<string, TimeseriesDatabase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): TimeseriesDatabase;
  /** The connection of the name, typed by its class. */
  get<D extends TimeseriesDatabase>(cls: TimeseriesDatabaseClass<D>, name?: string): D;
  get<D extends TimeseriesDatabase>(
    clsOrName?: string | TimeseriesDatabaseClass<D>,
    name?: string,
  ): TimeseriesDatabase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? 'default';
    const found = this._databases.get(given);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.not-found',
        'No time series connection of this name',
        { name: given },
      );
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.timeseries.wrong-class',
        'The time series connection of this name is of another class',
        { name: given, expected: cls.name, actual: found.constructor.name },
      );
    }
    return found;
  }

  find(name = 'default'): TimeseriesDatabase | undefined {
    return this._databases.get(name);
  }

  list(): TimeseriesDatabase[] {
    return [...this._databases.values()];
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
  }

  /** Remembers a setup until it is attached. */
  track(setup: object): void {
    this._pending.add(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.timeseries.duplicate-name`.
   */
  add(setup: object, database: TimeseriesDatabase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.timeseries.duplicate-name',
        'A time series connection of this name is already attached',
        { name: database.name },
      );
    }
    this._databases.set(database.name, database);
    stereotypes.$leyyo.mark(database, 'timeseries', { sub: database.tech });
  }

  /**
   * Stops the start when a setup was created and never attached.
   * @throws {DeveloperError} `leyyo.timeseries.not-attached`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.timeseries.not-attached',
        'A time series setup was created but never attached',
        { count: this._pending.size },
      );
    }
  }
}

/** The time series connections of the process: `timeseries.get('metrics')`. */
export const timeseries: TimeseriesPool = new TimeseriesPoolImpl();
