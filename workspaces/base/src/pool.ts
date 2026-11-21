import {
  DeveloperError,
  stereotypes,
  type HookAddOptions,
  type HookTransport,
  testResets,
} from '@leyyo/core';
import { TIMESERIES_DEFAULT_NAME, type TimeseriesBase } from './base.ts';
import { timeseriesHooks, type TimeseriesHook } from './hooks.ts';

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
export interface TimeseriesBaseClass<D extends TimeseriesBase> {
  /** The prototype every connection of the class has. */
  readonly prototype: D;
  /** The class name, for messages. */
  readonly name: string;
}

/** The time series connections of the process, by name. */
export interface TimeseriesPool {
  /**
   * The connection of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.timeseries.not-found` when there is none.
   */
  get(name?: string): TimeseriesBase;
  /**
   * The connection of the name, typed by its class (`main` when no name is given).
   * @throws {DeveloperError} `leyyo.timeseries.not-found` when there is none,
   * `leyyo.timeseries.wrong-class` when it is of another class.
   */
  get<D extends TimeseriesBase>(cls: TimeseriesBaseClass<D>, name?: string): D;
  /** The connection of the name, or `undefined`. */
  find(name?: string): TimeseriesBase | undefined;
  /** Every connection, in the order they were attached. */
  list(): TimeseriesBase[];
  /**
   * Attaches a hook that is told when a connection opens and closes (`docs/hooks.md` of
   * leyyo/common-mono): a `TimeseriesHook`, or a transport that sends its events on `timeseries.opened` and
   * `timeseries.closed`. `options.digestKey` digests the secrets of the options; without it they are
   * left out. It reaches every connection without hooks of its own (`.hook(...)` of its setup); with
   * `options.override` also those, and their own hooks are skipped then (`docs/hooks.md`, section
   * 1.1). Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(hookOrTransport: TimeseriesHook | HookTransport, options?: HookAddOptions): void;
  /** Only for tests: forgets every connection, setup and hook without closing them. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: TimeseriesPoolLeyyo;
}

/**
 * The members of `TimeseriesPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
interface TimeseriesPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;

  /** Forgets a setup that was built outside the pool (`TimeseriesSetup.$leyyo.build()`). */
  untrack(setup: object): void;

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.timeseries.duplicate-name`.
   */
  add(setup: object, database: TimeseriesBase): void;

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  verify(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class TimeseriesPoolImpl implements TimeseriesPool {
  private _view: TimeseriesPoolLeyyo | undefined;

  /**
   * Members only leyyo packages use.
   * @internal
   */
  get $leyyo(): TimeseriesPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      untrack: (setup) => {
        this._untrack(setup);
      },
      add: (setup, database) => {
        this._add(setup, database);
      },
      verify: () => {
        this._verify();
      },
    };
    return this._view;
  }

  private readonly _databases = new Map<string, TimeseriesBase>();
  private readonly _pending = new Set<object>();

  /** The connection of the name. */
  get(name?: string): TimeseriesBase;
  /** The connection of the name, typed by its class. */
  get<D extends TimeseriesBase>(cls: TimeseriesBaseClass<D>, name?: string): D;
  get<D extends TimeseriesBase>(
    clsOrName?: string | TimeseriesBaseClass<D>,
    name?: string,
  ): TimeseriesBase | D {
    const cls = typeof clsOrName === 'string' ? undefined : clsOrName;
    const given = (typeof clsOrName === 'string' ? clsOrName : name) ?? TIMESERIES_DEFAULT_NAME;
    const found = this._databases.get(given);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.not-found',
        'No time series connection of this name',
        {
          name: given,
          hint: 'The pool holds only attached connections, by name (main without one); setups left without .attach() are attached at bootstrap.',
          fix: `Create the setup under this name, e.g. TimeseriesInflux.named('${given}').configure(TIMESERIES_INFLUX_CONFIG), or ask for an attached name (${[...this._databases.keys()].join(', ') || 'none yet'}); read it after bootstrap.`,
        },
      );
    }
    if (cls !== undefined && !Object.prototype.isPrototypeOf.call(cls.prototype, found)) {
      throw new DeveloperError(
        'leyyo.timeseries.wrong-class',
        'The time series connection of this name is of another class',
        {
          name: given,
          expected: cls.name,
          actual: found.constructor.name,
          hint: 'timeseries.get(Class, name) checks that the connection of the name was created by that driver class.',
          fix: `Ask with the driver it was created with: timeseries.get(${found.constructor.name}, '${given}'), or ask for the name of a ${cls.name} connection.`,
        },
      );
    }
    return found;
  }

  find(name = TIMESERIES_DEFAULT_NAME): TimeseriesBase | undefined {
    return this._databases.get(name);
  }

  list(): TimeseriesBase[] {
    return [...this._databases.values()];
  }

  hook(hookOrTransport: TimeseriesHook | HookTransport, options?: HookAddOptions): void {
    timeseriesHooks.add(hookOrTransport, options);
  }

  $testReset(): void {
    this._databases.clear();
    this._pending.clear();
    timeseriesHooks.$testReset();
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`TimeseriesSetup.$leyyo.build()`). */
  private _untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached connection.
   * @throws {DeveloperError} `leyyo.timeseries.duplicate-name`.
   */
  private _add(setup: object, database: TimeseriesBase): void {
    this._pending.delete(setup);
    if (this._databases.has(database.name)) {
      throw new DeveloperError(
        'leyyo.timeseries.duplicate-name',
        'A time series connection of this name is already attached',
        {
          name: database.name,
          hint: 'Time series connections are told apart by their names across every driver; a second one with the same name could not be found again.',
          fix: `Create the "${database.name}" setup once, or give the second one another name: ${database.constructor.name}.named('other-name').configure(...).`,
        },
      );
    }
    this._databases.set(database.name, database);
    stereotypes.$leyyo.mark(database, 'timeseries', { sub: database.tech });
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  private _verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

/** The time series connections of the process: `timeseries.get('metrics')`. */
export const timeseries: TimeseriesPool = new TimeseriesPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.timeseries.timeseries', () => {
  timeseries.$testReset();
});
