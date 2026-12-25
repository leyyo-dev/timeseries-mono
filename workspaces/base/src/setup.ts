import {
  attachGuard,
  type ConfigClass,
  type ConfigRef,
  connections,
  DeveloperError,
  HookSet,
  type HookTransport,
  setupChecks,
  sourceSettings,
  type TransportHookOptions,
} from '@leyyo/core';
import { TIMESERIES_DEFAULT_NAME, type TimeseriesBase, type TimeseriesSettings } from './base.ts';
import type { TimeseriesHook } from './hooks.ts';
import { timeseries } from './pool.ts';

// The pool with the methods the package uses itself.

/**
 * Creates a time series connection from where its settings come from, its name, `.native(...)` and
 * the hooks of `.hook(...)`.
 */
export type TimeseriesFactory<D extends TimeseriesBase, O extends object, C extends object, L> = (
  settings: TimeseriesSettings<O, C>,
  name: string,
  native: L | undefined,
  hooks: HookSet<TimeseriesHook> | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface TimeseriesSetupLeyyo<D extends TimeseriesBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `timeseries`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.timeseries.missing-options`, `leyyo.core.config.no-config`,
   * `leyyo.core.setup.attached`.
   */
  build(): D;
}

/**
 * The setup of a time series connection: `.configure(...)` (required), `.native(...)` (optional),
 * `.hook(...)` (optional), `.attach()` (optional). Each method but `.hook(...)` is called at most
 * once; a setup is attached once, and one left without `.attach()` is attached at the start. `L` is
 * the type of the library's own options.
 */
export class TimeseriesSetup<
  D extends TimeseriesBase,
  O extends object,
  C extends object = O,
  L = never,
> {
  private readonly _name: string;
  private readonly _create: TimeseriesFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<TimeseriesHook> | undefined;
  private _isUsed = false;
  private _isOptional = false;
  private _leyyo: TimeseriesSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config class
   * (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: TimeseriesFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? TIMESERIES_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    attachGuard.check({
      kind: 'time series connection',
      name: this._name,
      owner: '@leyyo/timeseries',
      skipCreator: true,
    });
    timeseries.$leyyo.track(this);
  }

  /**
   * The settings of the connection: its options (`{ host, token, database }`), or its config,
   * read at bootstrap from the environment and the config files: the FQN token
   * (`TIMESERIES_INFLUX_CONFIG`), the config class, or an arrow returning it. A connection named
   * other than `main` reads `<PREFIX>_<NAME>_*` (`TIMESERIES_INFLUX_METRICS_HOST`).
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, credentials,
   * timeouts of the client). Leyyo's own settings win over them; the driver says which.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = { value: options };
    return this;
  }

  /**
   * Makes the connection optional: the application starts without it. When it cannot open, it is
   * logged once as down and tried again in the background; its operations fail at once with
   * `TimeseriesUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  optional(): this {
    this._assertOpen();
    this._assertOnce(this._isOptional ? true : undefined, 'optional');
    this._isOptional = true;
    connections.markOptional('timeseries', this._name);
    return this;
  }

  /**
   * Attaches a hook of this connection only (`docs/hooks.md` of leyyo/common-mono, section 1.1): a
   * `TimeseriesHook`, or a transport that sends its events on `timeseries.opened` and
   * `timeseries.closed`. The one setup method that may be called several times; each call adds a
   * hook. A connection with hooks of its own sends only to them, not to the hooks of the pool or of
   * every data source, unless one of those was attached with `override: true`.
   * `options.digestKey` digests the secrets of the options. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`, `leyyo.core.setup.attached`.
   */
  hook(value: TimeseriesHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    this._hooks ??= new HookSet<TimeseriesHook>('timeseries', '@leyyo/timeseries');
    this._hooks.add(value, options);
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens on its first call, at bootstrap when it is eager.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.timeseries.missing-options` without
   * `.configure(...)`, `leyyo.core.config.no-config`, `leyyo.core.setup.attached`,
   * `leyyo.timeseries.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'time series connection',
      name: this._name,
      owner: '@leyyo/timeseries',
    });
    const database = this._build();
    timeseries.$leyyo.add(this, database);
    return database;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): TimeseriesSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        // Also when the build fails: the caller has the error, and the pool must not build this
        // connection of another area again and report it at its next read.
        try {
          return this._build();
        } finally {
          timeseries.$leyyo.untrack(this);
        }
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.missing-options',
        'A time series setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its settings: the options themselves or the config section read at bootstrap.',
          fix: `Configure the "${this._name}" setup before it is attached: .configure({ host, database, ... }) or .configure(${setupChecks.configTokenOf(this._className)}) (the FQN of the driver's config).\nOr start with the static form: ${this._className}.named('${this._name}').configure(...).`,
        },
      );
    }
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'timeseries', name: this._name },
      TIMESERIES_DEFAULT_NAME,
    );
    // Used only once built: a build that fails leaves the setup open, so the start reports
    // the real error, not `leyyo.core.setup.attached`.
    this._isUsed = true;
    return this._create(settings, this._name, this._native?.value, this._hooks);
  }

  private _assertOnce(value: unknown, method: string): void {
    setupChecks.once(value, method, {
      area: 'timeseries',
      name: this._name,
      className: this._className,
    });
  }

  /** The driver class this setup builds, for the examples of its errors (`Timeseries<Driver>` without a config, so a memory or third-party driver is never named after another one). */
  private get _className(): string {
    return setupChecks.classOf(this._own, 'Timeseries<Driver>');
  }

  private _assertOpen(): void {
    setupChecks.open(this._isUsed, {
      area: 'timeseries',
      name: this._name,
      className: this._className,
    });
  }
}
