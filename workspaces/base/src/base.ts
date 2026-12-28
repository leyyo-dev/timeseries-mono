import { isDeepStrictEqual } from 'node:util';
import {
  BaseError,
  config,
  type ConnectionDirection,
  connections,
  DeveloperError,
  logger,
  sourceSettings,
  type SourceSettings,
  sourceHookTool,
  type HookSet,
} from '@leyyo/core';
import { TimeseriesAuthenticationError } from './timeseries-authentication.error.ts';
import { TimeseriesDatabaseError } from './timeseries-database.error.ts';
import { TimeseriesQueryError } from './timeseries-query.error.ts';
import { TimeseriesQuotaError } from './timeseries-quota.error.ts';
import { TimeseriesTimeoutError } from './timeseries-timeout.error.ts';
import { TimeseriesTooManyRowsError } from './timeseries-too-many-rows.error.ts';
import { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
import { timeseriesHooks, type TimeseriesHook } from './hooks.ts';
import { TimeseriesConfig } from './config/timeseries.config.ts';
import type { TimeseriesConnectionScope } from './timeseries-connection-scope.ts';
import { policyCheck, type TimeseriesDownsampling, type TimeseriesRetention } from './policy.ts';

/** The error classes of the package; `mapError` gives them back as they are. */
const OWN_ERRORS: readonly TimeseriesErrorClass[] = [
  TimeseriesUnavailableError,
  TimeseriesAuthenticationError,
  TimeseriesTimeoutError,
  TimeseriesQuotaError,
  TimeseriesQueryError,
  TimeseriesDatabaseError,
];
import {
  rangeTool,
  type TimeseriesFieldRange,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesSeries,
} from './range.ts';
import { timeseriesMetrics } from './metrics.ts';
import { FQN } from './leyyo/namespace.ts';

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type TimeseriesErrorClass =
  | typeof TimeseriesUnavailableError
  | typeof TimeseriesAuthenticationError
  | typeof TimeseriesTimeoutError
  | typeof TimeseriesQuotaError
  | typeof TimeseriesQueryError
  | typeof TimeseriesDatabaseError;

/** The options every time series driver's options extend. */
export interface TimeseriesOptions {
  /** The most points `write` sends in one call; 5000 when missing. */
  readonly maxBatchPoints?: number | undefined;
  /**
   * The most rows one `range` or `query` reads; 100000 when missing. One more stops the read with
   * `TimeseriesTooManyRowsError`: aggregate, narrow the time range or page instead.
   */
  readonly maxRows?: number | undefined;
  /**
   * How long a call (and the open of the connection) may take; it fails with
   * `TimeseriesTimeoutError` after that (the open with `TimeseriesUnavailableError`), while the
   * database may still finish it. 5 minutes by default (`dsr.10.3`); `0` turns the limit off.
   */
  readonly timeoutMs?: number | undefined;
  /**
   * Whether the connection opens at start. Off by default (on for the memory database): a time
   * series database only takes the application's calls, so it opens on its first call (a write, a
   * query, a range, a record, a ping), where the driver loads its library and makes its client, and
   * a wrong secret shows there. Its config is still read and checked at start. `TIMESERIES_EAGER`
   * wins over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * How long the client of the connection lives: `process` (default), one client for the process;
   * `request`, one client per request, only on a driver that runs per request
   * (`connectionScopes`), else a developer error (`leyyo.timeseries.unsupported-scope`). Given in
   * code only: no driver config reads it, as it follows the runtime, not the deployment.
   * It never opens at start: with `eager: true` or `TIMESERIES_EAGER=true` the request scope is a
   * developer error (`leyyo.timeseries.eager-request`).
   */
  readonly connectionScope?: TimeseriesConnectionScope | undefined;
}

/** A connection of another repo's driver that a time series driver builds on (`dsr.5`). */
export interface TimeseriesRoot {
  readonly name: string;
  readonly $leyyo: { options(): object; readonly library: unknown };
}

/** The name of a time series connection created without one. */
export const TIMESERIES_DEFAULT_NAME = 'main';

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type TimeseriesSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface TimeseriesBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `TIMESERIES_EAGER`, else its own `eager`, else the
   * driver's `defaultEager`. Reads its options (after the config load).
   */
  isEager(): boolean;
  /**
   * Sets how long the points of a measurement stay (a step of `@leyyo/timeseries-migrate`,
   * `timeseriesPolicies.retain`).
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-retention`
   * on a driver or a server that has none, and the developer errors of the driver.
   */
  retain(retention: TimeseriesRetention): Promise<void>;
  /**
   * Sets a downsampling rule (a step of `@leyyo/timeseries-migrate`,
   * `timeseriesPolicies.downsample`).
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-downsampling`
   * on a driver or a server that has none, and the developer errors of the driver.
   */
  downsample(rule: TimeseriesDownsampling): Promise<void>;
}

const log = logger.named(FQN.of('TimeseriesBase'));

/**
 * The values of options as plain data, to compare them: no class, no `undefined` field and no
 * empty object, so options given in code and a config with the same values are equal.
 */
const plain = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(plain);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const inner = plain(field);
    const isEmpty = typeof inner === 'object' && inner !== null && Object.keys(inner).length === 0;
    if (inner !== undefined && !isEmpty) {
      out[key] = inner;
    }
  }
  return out;
};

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
/** The most rows one `range` or `query` reads when `maxRows` is not given. */
const MAX_ROWS = 100_000;
/** The limit of a call without `timeoutMs`: a ceiling that only stops a call that never ends. */
const DEFAULT_TIMEOUT_MS = 300_000;
/** The longest `timeoutMs`: the longest delay of a Node.js timer; a longer one would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly TimeseriesConnectionScope[] = Object.freeze(['process']);

/**
 * A named connection to a time series database. Drivers extend it; it opens on its first call (at
 * bootstrap when it is eager) and the lifecycle closes it at shutdown.
 */
export abstract class TimeseriesBase<
  N = unknown,
  O extends TimeseriesOptions = TimeseriesOptions,
  C extends object = O,
> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its server: `outbound` for a time series database (it only takes the
   * application's calls; nothing inbound is mounted on it). Read by `TimeseriesHost` to decide when
   * the connection opens (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'outbound';

  /**
   * Whether a connection of the driver opens at start when neither its own `eager` (option or key)
   * nor `TIMESERIES_EAGER` says: off, so it opens on its first call. The memory database says
   * `true`: it loads no library and opens nothing real, so its `native` reads right after the
   * start; `eager: false` still makes it open on its first call.
   */
  static defaultEager = false;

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
  private readonly _timeseriesSettings: TimeseriesSettings<O, C>;
  private readonly _timeseriesLibrary: unknown;
  private readonly _timeseriesHooks: HookSet<TimeseriesHook> | undefined;
  private _timeseriesResolved: O | undefined;
  private _timeseriesLeyyo: TimeseriesBaseLeyyo<O> | undefined;
  private _native: N | undefined;
  /** The preparation of the store of records, and the client it is for. */
  private _recordsReady: { readonly native: N; readonly ready: Promise<void> } | undefined;
  /** The records of the memory database. */
  private readonly _processRecords = new Map<string, string>();
  /** The open in flight, so a second `connect` shares it and `close` waits for it. */
  private _connecting: Promise<void> | undefined;
  private _timeseriesOpenedAt = 0;
  private _timeseriesShared: { readonly area: string; readonly name: string } | undefined;

  /**
   * Takes the driver, the name, where the settings come from, what `.native(...)` gave and the
   * connection's own hooks (`.hook(...)` of its setup). Options
   * given in code are checked here; a config when it is read.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-name`, `leyyo.timeseries.invalid-option`,
   * `leyyo.timeseries.unsupported-scope`, `leyyo.timeseries.eager-request`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: TimeseriesSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    const given = name ?? TIMESERIES_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-name',
        'A time series connection name is kebab-case',
        {
          name: given,
          hint: 'Connection names are lookup keys, config prefixes (TIMESERIES_{DRIVER}_{NAME}_*), health check names and metric labels; kebab-case keeps one form.',
          fix: `Give the setup a kebab-case name: ${new.target.name}.named('metrics-raw').configure(...), or ${new.target.name}.configure(...) for main.`,
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._timeseriesSettings = settings;
    this._timeseriesLibrary = library;
    this._timeseriesHooks = hooks;
    if ('options' in settings) {
      this._checkOptions(settings.options);
      this._checkScope(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): TimeseriesBaseLeyyo<O> {
    this._timeseriesLeyyo ??= {
      options: () => this.resolved(),
      library: this._timeseriesLibrary,
      isEager: () =>
        !this._isPerRequest(this._areaSettings()?.eager) &&
        (this._areaSettings()?.eager ??
          (this.resolved().eager ??
            (this.constructor as { defaultEager?: boolean }).defaultEager) === true),
      retain: (retention) => this._retain(retention),
      downsample: (rule) => this._downsample(rule),
    };
    return this._timeseriesLeyyo;
  }

  /** What the driver does with its server: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they open.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`,
   * `leyyo.timeseries.invalid-option`, `leyyo.timeseries.unsupported-scope`,
   * `leyyo.timeseries.eager-request`.
   */
  protected resolved(): O {
    if (this._timeseriesResolved === undefined) {
      const read = sourceSettings.read(this._timeseriesSettings, {
        area: 'timeseries',
        name: this.name,
      });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      this._checkOptions(options);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        this._checkScope(options);
      }
      this._timeseriesResolved = options;
    }
    return this._timeseriesResolved;
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /**
   * The attached connection of the root driver a driver built on it shares (`dsr.5.5`): of the same
   * class as `own` (the connection the driver would open), without `.native(...)`, and with the
   * same connection parameters, compared after the config is resolved. `undefined` when none
   * matches; the driver then opens `own`. `area` is the root's area (`sql`, `cache`); the hooks'
   * `opened` names the shared connection with it (`sharedWith`).
   * @throws {DeveloperError} `leyyo.timeseries.ambiguous-share` when several match.
   */
  protected shareOf<R extends TimeseriesRoot>(
    own: R,
    attached: readonly R[],
    area: string,
  ): R | undefined {
    const wanted = this._parametersOf(own);
    const matches = attached.filter(
      (r) =>
        r.constructor === own.constructor &&
        r.$leyyo.library === undefined &&
        own.$leyyo.library === undefined &&
        isDeepStrictEqual(this._parametersOf(r), wanted),
    );
    if (matches.length > 1) {
      throw new DeveloperError(
        'leyyo.timeseries.ambiguous-share',
        'Several connections have the parameters of this time series connection',
        {
          connection: this.name,
          driver: this.tech,
          connections: matches.map((r) => r.name),
          hint: `A time series connection on a ${area} connection shares an attached one of the same class and parameters; with several matching it cannot choose.`,
          fix: `Keep one ${area} connection with these parameters (${matches.map((r) => r.name).join(', ')}) and read it by its name.\nOr give the "${this.name}" setup .native({ ... }), so it opens a connection of its own.`,
        },
      );
    }
    const shared = matches[0];
    this._timeseriesShared = shared === undefined ? undefined : { area, name: shared.name };
    if (shared !== undefined) {
      log.info('a time series connection shares a connection', {
        database: this.name,
        driver: this.tech,
        connection: shared.name,
      });
    }
    return shared;
  }

  /**
   * The client of the driver's library, for what Leyyo does not offer. With `connectionScope`
   * `process` it is one object for the process; with `request` it may be the client of the
   * current request only: read it where it is used, never keep it in a field or across requests
   * (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.timeseries.not-open` before `connect`.
   */
  get native(): N {
    if (this._native === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client of the library is created when the connection opens: on its first call, or at bootstrap (TimeseriesHost) for an eager one; it is gone after the close.',
          fix: `Await connect() of the "${this.name}" connection before reading native, read it after a call, or open it at start with .configure({ eager: true }) (TIMESERIES_<DRIVER>_EAGER=true, TIMESERIES_EAGER=true).\nIn a script without the lifecycle, call await connection.connect() first.`,
        },
      );
    }
    return this.clientOf(this._native);
  }

  /**
   * How long the client of the connection lives: `process` (default), one client opened once and
   * shared by every call until shutdown, so `native` is the same object for every call; `request`,
   * one client per request (an edge driver), so `native` belongs to the request that reads it and
   * is never kept beyond it. Read from the options, so after the config is loaded for a config
   * source.
   */
  get connectionScope(): TimeseriesConnectionScope {
    return this._scopeOf(this.resolved());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the connection is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly TimeseriesConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._native !== undefined;
  }

  /**
   * Opens the connection: `TimeseriesHost` calls it at bootstrap for an eager connection, else its
   * first call does, after the config is loaded; a connection left for its first call opens through
   * its state in `connections` of `@leyyo/core`, so its health check pings it from then on. Does
   * nothing when it is open; a second call while one is in flight shares it. Once open, the hooks
   * of the pool's `hook(...)` are told (`opened`).
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): it fails at once, so the next call opens again, and a client that opens
   * anyway is closed.
   * @throws {TimeseriesUnavailableError} and the other error classes, mapped from the library's error.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    const connection = connections.find('timeseries', this.name);
    if (connection?.isIdle === true) {
      // Its spec's open calls this again once the open was begun (no longer idle).
      return this._joined(connection.ensureOpen(), signal);
    }
    if (this._connecting !== undefined) {
      return this._joined(this._connecting, signal);
    }
    // A missing or wrong config is the config's error, never one of the database.
    this.resolved();
    const connecting = this._open(signal);
    this._connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this._connecting === connecting) {
        this._connecting = undefined;
      }
    }
  }

  /**
   * Waits for `work`, which others wait for too, no longer than `signal`: the caller gives up, the
   * work goes on.
   */
  private async _joined(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      return work;
    }
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      aborted.reject(
        new TimeseriesUnavailableError({
          connection: this.name,
          driver: this.tech,
          op: 'connect',
          reason: 'aborted',
        }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    try {
      await Promise.race([work, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Opens the client, or fails as soon as `signal` aborts; a client that still opens after that is
   * closed when it arrives.
   */
  private async _openWithin(signal: AbortSignal | undefined): Promise<N> {
    if (signal === undefined) {
      return this.open();
    }
    const params = { connection: this.name, driver: this.tech, op: 'connect', reason: 'aborted' };
    if (signal.aborted) {
      throw new TimeseriesUnavailableError(params);
    }
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(new TimeseriesUnavailableError(params));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const opening = (async () => this.open())();
    try {
      return await Promise.race([opening, aborted.promise]);
    } catch (e) {
      if (state.isAborted) {
        // An open that fails late opened nothing; a client that fails to close is logged.
        void opening.then(
          (late) =>
            Promise.resolve()
              .then(() => this.shut(late))
              .catch((f: unknown) => {
                log.warn('a client that opened after its open was aborted failed to close', f, {
                  connection: this.name,
                  driver: this.tech,
                });
              }),
          () => undefined,
        );
      }
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Opens the client, then reports it to the hooks; `connect` keeps it in flight. */
  private async _open(signal: AbortSignal | undefined): Promise<void> {
    try {
      // A client that opens after the timeout is closed when it arrives, never left open.
      this._native = await this._withTimeout(
        'connect',
        () => this._openWithin(signal),
        (late) => this.shut(late),
      );
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    this._timeseriesOpenedAt = Date.now();
    sourceHookTool.opened(timeseriesHooks, {
      area: 'timeseries',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._timeseriesSettings,
      options: this.resolved(),
      library: this._timeseriesLibrary,
      own: this._timeseriesHooks,
      ...(this._timeseriesShared === undefined ? {} : { sharedWith: this._timeseriesShared }),
    });
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. An
   * open still in flight is waited for and its client closed, so none is left behind. The hooks
   * are told (`closed`), also when the library fails to close it.
   * @throws {TimeseriesDatabaseError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    if (this._connecting !== undefined) {
      // Its failure belongs to the caller of `connect`; there is nothing to close then.
      await this._connecting.catch(() => undefined);
    }
    const native = this._native;
    if (native === undefined) {
      return;
    }
    this._native = undefined;
    // Of this client: a connect during the close sets the time of its own.
    const openedAt = this._timeseriesOpenedAt;
    try {
      await this.shut(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(timeseriesHooks, {
        area: 'timeseries',
        tech: this.tech,
        name: this.name,
        openedAt,
        own: this._timeseriesHooks,
      });
    }
  }

  /**
   * Writes points, in batches of at most `maxBatchPoints`; a point without a time gets the time of
   * the call. Nothing for no points. Batches already written stay when a later one fails.
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-point` for a point without a measurement or
   * fields.
   */
  async write(points: readonly TimeseriesPoint[]): Promise<void> {
    const native = await this._openNative('write');
    if (points.length === 0) {
      return;
    }
    const now = new Date();
    const stamped = points.map((p, index): TimeseriesStampedPoint => {
      this._check(p, index);
      return p.time === undefined ? { ...p, time: now } : (p as TimeseriesStampedPoint);
    });
    await this._call('write', async (signal) => {
      for (let start = 0; start < stamped.length; start += this._maxBatchPoints()) {
        await this.append(native, stamped.slice(start, start + this._maxBatchPoints()), signal);
        if (signal.aborted) {
          // Its caller was told that the write failed: the rest of the batches stay unsent.
          return;
        }
      }
    });
  }

  /**
   * Runs a query in the database's own language (SQL, InfluxQL) with its parameters.
   * @throws {DeveloperError} `leyyo.timeseries.no-query` when the database runs no text queries.
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async query<R = Record<string, unknown>>(
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    if (!this.hasQuery) {
      throw new DeveloperError(
        'leyyo.timeseries.no-query',
        'This time series database runs no text queries; use its native client',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'query(...) runs text in the language of the database; this driver has none (hasQuery is false).',
          fix: `Read with range({ measurement, field, from, to, aggregate? }), which every driver runs.\nOr use the library's client after bootstrap: timeseries.get(${this.constructor.name}, '${this.name}').native.`,
        },
      );
    }
    const native = await this._openNative('query');
    return this._call('query', async () => {
      const result = await this.run<R>(native, text, params);
      this._checkRows('query', result.rows.length);
      return result;
    });
  }

  /**
   * Reads one field of a measurement in a time range, the same on every driver: the raw points or
   * buckets of an aggregate, filtered by tags, one series per combination of the `groupBy` tags;
   * empty buckets filled by `aggregate.fill`, each series cut to `limit` points in `order`.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-range`.
   * @throws {TimeseriesTooManyRowsError} when the database answers more than `maxRows` rows, or
   * `fill` would make more than `maxRows` points in one series before `limit`, or in all after it.
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async range(range: TimeseriesRange): Promise<TimeseriesSeries[]> {
    rangeTool.check(this.name, this.tech, range);
    if (range.aggregate?.fill !== undefined) {
      // Every bucket of a filled series is a point: one series alone may not pass maxRows.
      this._checkRows('range', rangeTool.bucketCountOf(range));
    }
    const native = await this._openNative('range');
    const fields = typeof range.field === 'string' ? [range.field] : range.field;
    const read = await Promise.all(
      fields.map(async (field) => {
        const one: TimeseriesFieldRange = { ...range, field };
        const rows = await this._call('range', async () => {
          const fetched = await this.fetch(native, one);
          this._checkRows('range', fetched.length);
          return fetched;
        });
        const series = rangeTool.seriesOf(one, rows, this.hasNativeAggregation, this.maxRows);
        if (series === undefined) {
          throw this.tooManyRows('range');
        }
        return series;
      }),
    );
    return read.flat();
  }

  /**
   * Whether the database keeps records it can write atomically (`setRecordIf`): a matched count, a
   * duplicate key, one script (PostgreSQL, MongoDB, Redis), or the process's own memory for the
   * memory database. InfluxDB and QuestDB keep plain records only (`hasPlainRecords`);
   * VictoriaMetrics none.
   */
  get hasRecords(): boolean {
    return (
      this.keepsRecordsInProcess ||
      (this.readRecord !== undefined && this.writeRecordIf !== undefined)
    );
  }

  /**
   * Whether the database keeps records at all (`getRecord`, `setRecord`): those of `hasRecords`,
   * and InfluxDB and QuestDB, which write them plainly, with no compare, in a store with no
   * retention. VictoriaMetrics keeps only numbers, for its retention: none.
   */
  get hasPlainRecords(): boolean {
    return this.hasRecords || (this.readRecord !== undefined && this.writeRecord !== undefined);
  }

  /**
   * The value of a record: a small keyed text the driver keeps beside the series
   * (`leyyo_timeseries_records`), for leases, locks and histories (`@leyyo/timeseries-migrate`);
   * `undefined` when there is none.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-record-key`, `leyyo.timeseries.no-records`
   * for a database without records (`hasPlainRecords`).
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async getRecord(key: string): Promise<string | undefined> {
    this._checkRecords(key, this.hasPlainRecords);
    if (this.keepsRecordsInProcess) {
      return this._processRecords.get(key);
    }
    const native = await this._openNative('get-record');
    return this._call('get-record', async () => {
      await this._prepareRecords(native);
      return this.readRecord?.(native, key);
    });
  }

  /**
   * Writes a record only while it holds `expected` (`undefined`: while it is missing), atomically:
   * two processes that read the same value never both write. `next` `undefined` removes it. A
   * write another process made at the same time is `false`, as a value that differs is.
   * @returns Whether it was written.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-record-key`, `leyyo.timeseries.no-records`
   * for a database without atomic records (`hasRecords`).
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async setRecordIf(
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    this._checkRecords(key, this.hasRecords);
    if (this.keepsRecordsInProcess) {
      if (this._processRecords.get(key) !== expected) {
        return false;
      }
      if (next === undefined) {
        this._processRecords.delete(key);
      } else {
        this._processRecords.set(key, next);
      }
      return true;
    }
    const native = await this._openNative('set-record');
    return this._call('set-record', async () => {
      await this._prepareRecords(native);
      return (await this.writeRecordIf?.(native, key, expected, next)) === true;
    });
  }

  /**
   * Writes a record whatever it holds, for one process that is the only writer (a task of a deploy
   * job): on a database with atomic records it is a `setRecordIf` from the value read.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-record-key`, `leyyo.timeseries.no-records`
   * for a database without records (`hasPlainRecords`).
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async setRecord(key: string, value: string): Promise<void> {
    this._checkRecords(key, this.hasPlainRecords);
    if (this.hasRecords) {
      await this.setRecordIf(key, await this.getRecord(key), value);
      return;
    }
    const native = await this._openNative('set-record');
    await this._call('set-record', async () => {
      await this._prepareRecords(native);
      await this.writeRecord?.(native, key, value);
    });
  }

  /**
   * Creates the store of the records once per client; calls at the same time share the one
   * preparation, and a failed one is tried again by the next call.
   */
  private async _prepareRecords(native: N): Promise<void> {
    if (this._recordsReady?.native !== native) {
      const ready = Promise.resolve(this.prepareRecords?.(native));
      this._recordsReady = { native, ready };
      ready.catch(() => {
        if (this._recordsReady?.ready === ready) {
          this._recordsReady = undefined;
        }
      });
    }
    await this._recordsReady.ready;
  }

  /**
   * A record key: letters, digits and `:._-`, at most 200 characters; a database with the records
   * the call needs.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-record-key`, `leyyo.timeseries.no-records`.
   */
  private _checkRecords(key: string, isKept: boolean): void {
    if (!isKept) {
      throw new DeveloperError(
        'leyyo.timeseries.no-records',
        `${this.tech} (${this.name}) keeps no records of this kind`,
        {
          connection: this.name,
          driver: this.tech,
          atomic: this.hasRecords,
          plain: this.hasPlainRecords,
          hint: `${this.tech} cannot write a record atomically${this.hasPlainRecords ? '' : ', nor keep one past its retention'}.`,
          fix: this.hasPlainRecords
            ? 'Run what needs the record from one process (`leyyo run timeseries.migrate` in a deploy job) and write it with setRecord.\nCheck .hasRecords in code that runs on several databases.'
            : 'Keep what needs a record elsewhere; set the retention and the rest of the database in its own config.\nCheck .hasPlainRecords in code that runs on several databases.',
        },
      );
    }
    if (!/^[A-Za-z0-9:._-]{1,200}$/.test(key)) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-record-key',
        `Invalid record key: ${key}`,
        {
          connection: this.name,
          driver: this.tech,
          key,
          hint: 'A record key is a row key, a document id or a tag value in every database, kept plain so it reads the same in each: letters, digits and :._- only.',
          fix: "Give a key such as 'lease:migrate' or 'history'.",
        },
      );
    }
  }

  /**
   * The health check of the database: asks the server whether it answers.
   * @throws {TimeseriesUnavailableError} when the connection cannot open (it opens on its first
   * call) or is closed, and the other error classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    const native = await this._openNative('ping');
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
      return cls.from(e, { connection: this.name, driver: this.tech, op });
    }
    return e instanceof BaseError
      ? e
      : TimeseriesDatabaseError.from(e, { connection: this.name, driver: this.tech, op });
  }

  /**
   * The client a call runs on, given the one `open` gave: itself by default. A driver whose client
   * can be replaced underneath it (a shared connection of another repo) gives the current one.
   */
  protected clientOf(native: N): N {
    return native;
  }

  /** Creates the client of the library and checks that the database answers. */
  protected abstract open(): Promise<N>;
  /** Closes the client of the library. */
  protected abstract shut(native: N): Promise<void>;
  /** Asks the server whether it answers. */
  protected abstract sendPing(native: N): Promise<void>;
  /**
   * Writes one batch of points; never called with none. `signal` is one per write, the same for all
   * its batches; it aborts when the call ran out of
   * its time (`timeoutMs`): a driver that lets batches wait does not send one after that.
   */
  protected abstract append(
    native: N,
    points: readonly TimeseriesStampedPoint[],
    signal: AbortSignal,
  ): Promise<void>;
  /** Runs one query; only called when `hasQuery` is `true`. */
  /**
   * The rows of a checked range: filtered by `where` and the time range, with the values of the
   * `groupBy` tags; buckets of the aggregate when `hasNativeAggregation` is `true`, raw points
   * otherwise.
   */
  protected abstract fetch(
    native: N,
    range: TimeseriesFieldRange,
  ): Promise<readonly TimeseriesRangeRow[]>;
  protected abstract run<R>(
    native: N,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>>;
  /** The error class of a library error; `undefined` for `TimeseriesDatabaseError`. */
  protected abstract errorClassOf(e: unknown): TimeseriesErrorClass | undefined;

  /** Whether the records live in the connection's own memory: the memory database. */
  protected readonly keepsRecordsInProcess: boolean = false;
  /**
   * Creates the store of the records when it is missing (a table, a collection, a database
   * `leyyo_timeseries_records`); once per client, before the first record is read or written.
   */
  protected prepareRecords?(native: N): Promise<void>;
  /** The value of a record, `undefined` when there is none. */
  protected readRecord?(native: N, key: string): Promise<string | undefined>;
  /**
   * Writes a record only while it holds `expected` (`undefined`: missing), atomically; `next`
   * `undefined` removes it. A write that lost to another answers `false`. With `readRecord`, it
   * makes `hasRecords`.
   */
  protected writeRecordIf?(
    native: N,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean>;
  /**
   * Writes a record plainly, for a database without a conditional write; with `readRecord`, it
   * makes `hasPlainRecords`.
   */
  protected writeRecord?(native: N, key: string, value: string): Promise<void>;
  /**
   * Sets the retention of a measurement (of the database, on a driver whose retention holds for
   * all of it); checked by the base. A driver without it refuses with
   * `leyyo.timeseries.no-retention`; one that has it throws its own developer errors for what its
   * database cannot hold (a unit, a scope).
   */
  protected applyRetention?(native: N, retention: TimeseriesRetention): Promise<void>;
  /**
   * Sets a downsampling rule; checked by the base. A driver without it refuses with
   * `leyyo.timeseries.no-downsampling`.
   */
  protected applyDownsampling?(native: N, rule: TimeseriesDownsampling): Promise<void>;
  /**
   * Why the driver has no retention or no downsampling, and what to do instead: the `hint` and the
   * `fix` of `leyyo.timeseries.no-retention` / `leyyo.timeseries.no-downsampling`.
   */
  protected policyRefusal(kind: 'retention' | 'downsampling'): {
    readonly hint: string;
    readonly fix: string;
  } {
    return {
      hint: `${this.tech} has no ${kind} rule that Leyyo can set.`,
      fix: `Set the ${kind} in the database's own config, or keep the measurement in a driver that has it (see the README of @leyyo/timeseries-migrate).`,
    };
  }

  /**
   * Sets a retention through the driver, under the limit of a call and measured (`retention`).
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-retention`.
   */
  private async _retain(retention: TimeseriesRetention): Promise<void> {
    policyCheck.retention(this.name, this.tech, retention);
    if (this.applyRetention === undefined) {
      const { hint, fix } = this.policyRefusal('retention');
      throw new DeveloperError(
        'leyyo.timeseries.no-retention',
        `${this.tech} (${this.name}) has no retention that a migration can set`,
        { connection: this.name, driver: this.tech, hint, fix },
      );
    }
    const native = await this._openNative('retention');
    await this._call(
      'retention',
      () => this.applyRetention?.(native, retention) ?? Promise.resolve(),
    );
  }

  /**
   * Sets a downsampling rule through the driver, under the limit of a call and measured
   * (`downsampling`).
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-downsampling`.
   */
  private async _downsample(rule: TimeseriesDownsampling): Promise<void> {
    policyCheck.downsampling(this.name, this.tech, rule);
    if (this.applyDownsampling === undefined) {
      const { hint, fix } = this.policyRefusal('downsampling');
      throw new DeveloperError(
        'leyyo.timeseries.no-downsampling',
        `${this.tech} (${this.name}) has no downsampling that a migration can set`,
        { connection: this.name, driver: this.tech, hint, fix },
      );
    }
    const native = await this._openNative('downsampling');
    await this._call(
      'downsampling',
      () => this.applyDownsampling?.(native, rule) ?? Promise.resolve(),
    );
  }

  /**
   * The most rows one `range` or `query` reads: `maxRows`, 100000 by default. A driver stops
   * reading at one more (`collect`, a `LIMIT` of `maxRows + 1`); the base checks every result too.
   */
  protected get maxRows(): number {
    return this.resolved().maxRows ?? MAX_ROWS;
  }

  /**
   * The rows of a result read one by one, at most `maxRows`: one more stops the reading (the
   * iterator is closed, which cancels a stream or a cursor) with `TimeseriesTooManyRowsError`.
   */
  protected async collect<T>(op: string, rows: AsyncIterable<T> | Iterable<T>): Promise<T[]> {
    const max = this.maxRows;
    const out: T[] = [];
    for await (const row of rows) {
      if (out.length >= max) {
        throw this.tooManyRows(op);
      }
      out.push(row);
    }
    return out;
  }

  /**
   * The limit of a call in milliseconds (`timeoutMs`, 5 minutes by default); `0` when there is
   * none. A driver gives it to its library as the time the database may spend on a call (a query
   * deadline, `maxTimeMS`), so the work stops on the server too when the call gives up.
   */
  protected get callTimeoutMs(): number {
    return this.resolved().timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * A limit of the driver's library, kept below the limit of a call (`callTimeoutMs`): `ms`, or
   * the limit of a call when that is shorter.
   */
  protected withinCall(ms: number): number {
    const call = this.callTimeoutMs;
    return call > 0 ? Math.min(ms, call) : ms;
  }

  /**
   * Runs an extra operation of a driver (one the base has no method for, e.g. creating a
   * collection) the way the base runs its own: under the limit of a call (`timeoutMs`), measured
   * (`timeseriesMetrics`), its error mapped with `mapError`, and failing at once while an optional
   * connection is down.
   * @throws {BaseError} the error of the operation, mapped with `mapError`.
   */
  protected runCall<T>(op: string, call: () => Promise<T>): Promise<T> {
    return this._call(op, call);
  }

  /**
   * Told when a call ran out of its time (`timeoutMs`), before its caller gets the error; a driver
   * whose library never gives up on a lost connection replaces it here. Nothing by default.
   */
  protected callTimedOut?(op: string): void;

  /** The error of a result with more than `maxRows` rows. */
  protected tooManyRows(op: string): TimeseriesTooManyRowsError {
    return new TimeseriesTooManyRowsError({
      connection: this.name,
      driver: this.tech,
      op,
      maxRows: this.maxRows,
    });
  }

  /** @throws {TimeseriesTooManyRowsError} when a result has more than `maxRows` rows. */
  private _checkRows(op: string, count: number): void {
    if (count > this.maxRows) {
      throw this.tooManyRows(op);
    }
  }

  /**
   * Runs an operation on the database: measures it (`timeseriesMetrics`) and maps its error.
   * @throws {BaseError} the error of the operation, mapped with `mapError`.
   */
  private async _call<T>(op: string, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    // The state of an optional connection: down, its operations fail at once (not the ping, which
    // tells whether it is back).
    const connection = connections.find('timeseries', this.name);
    if (op !== 'ping') {
      connection?.assertUp();
    }
    const startedAt = performance.now();
    try {
      const value = await this._withTimeout(op, call);
      timeseriesMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      connection?.report();
      return value;
    } catch (e) {
      timeseriesMetrics.measured(this.name, op, 'error', (performance.now() - startedAt) / 1000);
      const error = this.mapError(e, op);
      connection?.report(error);
      throw error;
    }
  }

  /**
   * Runs a call, failing when it takes longer than `timeoutMs`: opening the connection with
   * `TimeseriesUnavailableError` (there is no connection yet), any other call with
   * `TimeseriesTimeoutError`, which leaves the connection up. A value the call still gives after
   * the timeout goes to `late` (a client to close), if given; a failure there is logged. The signal
   * of the call aborts at the timeout, and `callTimedOut` is told.
   */
  private async _withTimeout<T>(
    op: string,
    call: (signal: AbortSignal) => Promise<T>,
    late?: (value: T) => Promise<void>,
  ): Promise<T> {
    const timeoutMs = this.callTimeoutMs;
    const controller = new AbortController();
    if (timeoutMs === 0) {
      return call(controller.signal);
    }
    let timer: NodeJS.Timeout | undefined;
    const state = { isExpired: false };
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        state.isExpired = true;
        controller.abort();
        this.callTimedOut?.(op);
        const cls = op === 'connect' ? TimeseriesUnavailableError : TimeseriesTimeoutError;
        reject(new cls({ connection: this.name, driver: this.tech, op, timeoutMs }));
      }, timeoutMs);
    });
    // A call that throws at once rejects here, so the timer is cleared below.
    const pending = (async () => call(controller.signal))();
    try {
      return await Promise.race([pending, expired]);
    } catch (e) {
      if (state.isExpired) {
        // The late outcome has nobody to go to: a client that opened is closed, an error dropped.
        pending.then(
          (value) =>
            Promise.resolve()
              .then(() => late?.(value))
              .catch((f: unknown) => {
                log.error('a client that opened after the timeout failed to close', f, {
                  database: this.name,
                  driver: this.tech,
                  op,
                });
              }),
          () => undefined,
        );
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Opens a connection left for its first call, through its entry in `connections` of
   * `@leyyo/core` (`ensureOpen`): concurrent first calls share one open, and an optional one known
   * to be down fails at once. Does nothing when it is open, or when no host registered it (the
   * operation then fails with `TimeseriesUnavailableError`). A driver calls it before an operation
   * of its own that reads `native` (`createMeasurement`).
   * @throws {BaseError} what the open throws, or `TimeseriesUnavailableError` once the host stopped.
   */
  protected async openOnFirstUse(): Promise<void> {
    if (this._native !== undefined) {
      return;
    }
    await connections.find('timeseries', this.name)?.ensureOpen();
  }

  /**
   * The native client of the connection, the current one (`clientOf`), opened on its first call.
   * @throws {TimeseriesUnavailableError} when it cannot open or is closed.
   */
  private async _openNative(op: string): Promise<N> {
    await this.openOnFirstUse();
    if (this._native === undefined) {
      throw new TimeseriesUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    return this.clientOf(this._native);
  }

  /** `TIMESERIES_EAGER`, once the config is loaded. */
  private _areaSettings(): TimeseriesConfig | undefined {
    return config.isLoaded ? config.get(TimeseriesConfig) : undefined;
  }

  /**
   * The connection parameters of a root connection, as plain data (`dsr.5.5`): its options without
   * `eager`, which says when it opens, not where, and with `connectionScope` `process` taken as the
   * default it is, so a root that names it still matches one that leaves it out (sql-22).
   */
  private _parametersOf(root: TimeseriesRoot): unknown {
    const parameters: Record<string, unknown> = { ...root.$leyyo.options() };
    delete parameters['eager'];
    if (parameters['connectionScope'] === 'process') {
      delete parameters['connectionScope'];
    }
    return plain(parameters);
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` with the request scope.
   * @throws {DeveloperError} `leyyo.timeseries.unsupported-scope`,
   * `leyyo.timeseries.eager-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && options.eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.timeseries.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): TimeseriesConnectionScope {
    return options.connectionScope ?? 'process';
  }

  /**
   * Whether the connection has the request scope, so nothing opens it at start: its client opens
   * per request.
   * @throws {DeveloperError} `leyyo.timeseries.eager-request` when `TIMESERIES_EAGER` (`area`)
   * turns it on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this.resolved()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('TIMESERIES_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a connection with the request scope at start.
   * @throws {DeveloperError} `leyyo.timeseries.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.timeseries.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the connection cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" connection (or set it false) and unset TIMESERIES_EAGER and TIMESERIES_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  /**
   * Checks that a point has a measurement and fields.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-point`.
   */
  /** The most points sent in one call. */
  private _maxBatchPoints(): number {
    return this.resolved().maxBatchPoints ?? MAX_BATCH_POINTS;
  }

  /**
   * @throws {DeveloperError} `leyyo.timeseries.invalid-option` for a wrong `maxBatchPoints`,
   * `maxRows` or `timeoutMs`.
   */
  private _checkOptions(options: O): void {
    const timeoutMs = options.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-option',
        'timeoutMs is an integer from 0 to 2147483647',
        {
          name: this.name,
          option: 'timeoutMs',
          hint: 'timeoutMs is how long a call may take, in whole milliseconds; 0 turns the limit off. A negative or fractional value cannot limit a call, and a timer longer than 2147483647 ms would fire at once.',
          fix: `Set it to an integer from 0 to 2147483647, e.g. .configure({ ..., timeoutMs: 300000 }), or TIMESERIES_{DRIVER}_TIMEOUT_MS=300000 in the config of "${this.name}" (TIMESERIES_{DRIVER}_{NAME}_TIMEOUT_MS for a name other than main); leave it out for the default (5 minutes).`,
        },
      );
    }
    const maxRows = options.maxRows;
    if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 1)) {
      throw new DeveloperError('leyyo.timeseries.invalid-option', 'maxRows is a positive integer', {
        name: this.name,
        option: 'maxRows',
        hint: 'maxRows is the most rows one range or query reads before it stops with TimeseriesTooManyRowsError; it needs a whole number of at least 1 (100000 when missing).',
        fix: `Set it to a positive integer, e.g. .configure({ ..., maxRows: 100000 }), or TIMESERIES_{DRIVER}_MAX_ROWS=100000 in the config of "${this.name}" (TIMESERIES_{DRIVER}_{NAME}_MAX_ROWS for a name other than main); leave it out for the default.`,
      });
    }
    const max = options.maxBatchPoints;
    if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-option',
        'maxBatchPoints is a positive integer',
        {
          name: this.name,
          option: 'maxBatchPoints',
          hint: 'maxBatchPoints is the most points sent in one call; it needs a whole number of at least 1 (5000 when missing).',
          fix: `Set it to a positive integer, e.g. .configure({ ..., maxBatchPoints: 5000 }), or TIMESERIES_{DRIVER}_MAX_BATCH_POINTS=5000 in the config of "${this.name}" (TIMESERIES_{DRIVER}_{NAME}_MAX_BATCH_POINTS for a name other than main); leave it out for the default.`,
        },
      );
    }
  }

  private _check(point: TimeseriesPoint, index: number): void {
    if (point.measurement === '' || Object.keys(point.fields).length === 0) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-point',
        'A point needs a measurement and at least one field',
        {
          connection: this.name,
          driver: this.tech,
          index,
          measurement: point.measurement,
          hint: 'A point is stored under its measurement, and a point without fields has no value to store.',
          fix: `Give the point at index ${String(index)} a measurement and at least one field: { measurement: 'cpu', tags: { host }, fields: { usage: 0.42 }, time }.`,
        },
      );
    }
  }
}
