import { DeveloperError, logger, networkErrors, transportPolicy, type HookSet } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  timeseriesDriverTool,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  type TimeseriesParams,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesRetention,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import type {
  ClientOptions,
  InfluxDBClient,
  Point,
  QParamType,
} from '@influxdata/influxdb3-client';
import { TimeseriesInfluxConfig, type TimeseriesInfluxOptions } from './config/influx.config.ts';
import { influxLibrary } from './influx-library.ts';

/** The library's own options of `.native(...)`: timeouts, the auth scheme, write and query options. */
export type TimeseriesInfluxNative = Omit<ClientOptions, 'host' | 'database' | 'token'>;

/**
 * The setup of `TimeseriesInflux`: `.configure(...)`, `.native(...)` with the options of the
 * client, `.attach()`.
 */
export class TimeseriesInfluxSetup extends TimeseriesSetup<
  TimeseriesInflux,
  TimeseriesInfluxOptions,
  TimeseriesInfluxOptions,
  TimeseriesInfluxNative
> {}

const log = logger.named('leyyo.timeseries.TimeseriesInflux');

/**
 * The client's own deadline of a query (gRPC), 60 s; kept within `timeoutMs`, so a query the call
 * gave up on also ends on the server, unless `.native({ queryTimeout })` sets another.
 */
const QUERY_TIMEOUT_MS = 60_000;

/**
 * The database of the records (`getRecord`, `setRecord`), apart from the application's own, which
 * may have a retention period: InfluxDB 3 Core creates it on the first write, with none.
 */
const RECORDS_DATABASE = 'leyyo_timeseries_records';

/** The measurement of the records: the key a tag, the value a string field. */
const RECORDS_MEASUREMENT = 'leyyo_record';

/**
 * Messages of a query on records that were never written: the database of the records is missing
 * (made on the first write), or the measurement in it.
 */
const NO_RECORDS = /database not found|table '[^']*leyyo_record' not found/i;

/** The HTTP transport inside the InfluxDB 3 client (`_transport`), as far as it is used here. */
interface InfluxTransport {
  request(
    path: string,
    body: unknown,
    options: { readonly method: string; readonly headers?: Readonly<Record<string, string>> },
  ): Promise<unknown>;
}

/** HTTP statuses of the write API, by class. */
const STATUSES: Readonly<Record<number, TimeseriesErrorClass>> = {
  400: TimeseriesQueryError,
  401: TimeseriesAuthenticationError,
  403: TimeseriesAuthenticationError,
  404: TimeseriesQueryError,
  413: TimeseriesQueryError,
  422: TimeseriesQueryError,
  408: TimeseriesTimeoutError,
  429: TimeseriesQuotaError,
  // A server that answers is reached (dsr.10.1): busy is a quota, never down (dsr.10.2).
  503: TimeseriesQuotaError,
  504: TimeseriesTimeoutError,
};

/** gRPC status names of the query API (Arrow Flight, the `code` of its `RpcError`), by class. */
const GRPC_CODES: Readonly<Record<string, TimeseriesErrorClass>> = {
  INVALID_ARGUMENT: TimeseriesQueryError,
  NOT_FOUND: TimeseriesQueryError,
  DEADLINE_EXCEEDED: TimeseriesTimeoutError,
  UNAVAILABLE: TimeseriesUnavailableError,
  PERMISSION_DENIED: TimeseriesAuthenticationError,
  UNAUTHENTICATED: TimeseriesAuthenticationError,
  RESOURCE_EXHAUSTED: TimeseriesQuotaError,
};

/**
 * An InfluxDB database through the InfluxDB 3 client:
 * `TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach()` reads
 * `TIMESERIES_INFLUX_*`, `.configure({ host, token, database })` takes the options. Points are
 * written with the line protocol (v2 and v3 servers); a `number` is a float field, a `bigint` an
 * integer field. Queries are SQL by default, InfluxQL with `queryOptions: { type: 'influxql' }`,
 * both over Arrow Flight (InfluxDB 3 only); parameters are named (`$host`) and given as an object.
 */
export class TimeseriesInflux extends TimeseriesBase<InfluxDBClient, TimeseriesInfluxOptions> {
  private readonly _library: TimeseriesInfluxNative;

  /** The setup of an InfluxDB database. */
  static create(name?: string): TimeseriesInfluxSetup {
    return new TimeseriesInfluxSetup(
      name,
      (settings, n, library, hooks) => new TimeseriesInflux(n, settings, library, hooks),
      TimeseriesInfluxConfig,
    );
  }

  /** @throws {DeveloperError} `leyyo.timeseries.influx.missing-database` for an empty database. */
  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesInfluxOptions, TimeseriesInfluxOptions>,
    library: TimeseriesInfluxNative | undefined,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('influx', name, settings, library, hooks);
    this._library = library ?? {};
    if ('options' in settings && settings.options.database === '') {
      throw new DeveloperError(
        'leyyo.timeseries.influx.missing-database',
        'An InfluxDB connection needs a database',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'InfluxDB 3 writes and queries in one database; the client has no default.',
          fix: `Give the "${this.name}" setup a database: TimeseriesInflux.named('${this.name}').configure({ host, token, database: 'metrics' }), or set TIMESERIES_INFLUX_DATABASE (TIMESERIES_INFLUX_{NAME}_DATABASE for a name other than main).`,
        },
      );
    }
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: TimeseriesInfluxOptions): TimeseriesInfluxOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes over `https://` with the certificate verified (the token goes with every call), unless it
   * has an exception (`insecure`). `transportOptions: { rejectUnauthorized: false }` of
   * `.native(...)` reads `unverified`.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: TimeseriesInfluxOptions): void {
    const transport = this._library.transportOptions as
      { readonly rejectUnauthorized?: unknown } | undefined;
    transportPolicy.check({
      kind: 'influx',
      name: this.name,
      address: options.host,
      tls: !/^https:/i.test(options.host)
        ? 'none'
        : transport?.rejectUnauthorized === false
          ? 'unverified'
          : 'verified',
      hasCredentials: options.token !== undefined,
      insecure: options.insecure,
      setting: 'TIMESERIES_INFLUX_HOST (https://), or TIMESERIES_INFLUX_INSECURE_REASON',
    });
  }

  /**
   * Loads the InfluxDB 3 client (an application whose connection never opens never loads it),
   * creates the client and checks that the server answers.
   */
  protected async open(): Promise<InfluxDBClient> {
    const { InfluxDBClient } = await influxLibrary.load();
    const { host, database, token } = this.resolved();
    for (const key of ['host', 'database', 'token'] as const) {
      if ((this._library as Partial<ClientOptions>)[key] !== undefined) {
        log.warn('an option of .native(...) is overridden by the options', {
          option: key,
          database: this.name,
        });
      }
    }
    const client = new InfluxDBClient({
      queryTimeout: this.withinCall(QUERY_TIMEOUT_MS),
      ...this._library,
      host,
      database,
      ...(token === undefined ? {} : { token }),
    });
    try {
      await client.getServerVersion();
    } catch (e) {
      await client.close().catch(() => undefined);
      throw e;
    }
    return client;
  }

  protected async shut(native: InfluxDBClient): Promise<void> {
    await native.close();
  }

  protected async sendPing(native: InfluxDBClient): Promise<void> {
    await native.getServerVersion();
  }

  protected async append(
    native: InfluxDBClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    await native.write(
      points.map((p) => this._pointOf(p)),
      this.resolved().database,
    );
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** SQL over Arrow Flight; buckets with `date_bin`, aligned to the epoch. */
  protected async fetch(
    native: InfluxDBClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const field = timeseriesDriverTool.quote(range.field);
    const params: Record<string, QParamType> = {};
    const where = [
      `time >= to_timestamp('${range.from.toISOString()}')`,
      `time < to_timestamp('${range.to.toISOString()}')`,
      `${field} IS NOT NULL`,
      ...Object.entries(range.where ?? {}).map(([k, v], index) => {
        params[`w${String(index)}`] = v;
        return `${timeseriesDriverTool.quote(k)} = $w${String(index)}`;
      }),
    ].join(' AND ');
    const aggregate = range.aggregate;
    const time =
      aggregate === undefined
        ? 'time'
        : `date_bin(INTERVAL '${String(aggregate.everyMs)} milliseconds', time, to_timestamp('1970-01-01T00:00:00Z'))`;
    const value =
      aggregate === undefined
        ? field
        : aggregate.fn === 'first'
          ? `first_value(${field} ORDER BY time)`
          : aggregate.fn === 'last'
            ? `last_value(${field} ORDER BY time)`
            : `${aggregate.fn}(${field})`;
    const columns = [
      `${time} AS "__t"`,
      `${value} AS "__v"`,
      ...groupBy.map((g, index) => `${timeseriesDriverTool.quote(g)} AS "__g${String(index)}"`),
    ];
    const groups = [time, ...groupBy.map((g) => timeseriesDriverTool.quote(g))];
    const sql = `SELECT ${columns.join(', ')} FROM ${timeseriesDriverTool.quote(range.measurement)} WHERE ${where}${
      aggregate === undefined ? '' : ` GROUP BY ${groups.join(', ')}`
    } LIMIT ${String(this.maxRows + 1)}`;
    const options = Object.keys(params).length === 0 ? undefined : { params };
    const rows = await this.collect('range', native.query(sql, this.resolved().database, options));
    return rows.map((row) => ({
      time: new Date(msOf(row['__t'])),
      value: Number(row['__v']),
      tags: Object.fromEntries(
        groupBy.map((g, index) => [g, timeseriesDriverTool.stringOf(row[`__g${String(index)}`])]),
      ),
    }));
  }

  protected async run<R>(
    native: InfluxDBClient,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    const options = params === undefined ? undefined : { params: this._paramsOf(params) };
    // Read row by row: one more than maxRows closes the stream with TimeseriesTooManyRowsError.
    const rows = await this.collect('query', native.query(text, this.resolved().database, options));
    return { rows: rows as R[] };
  }

  /**
   * Reads the newest value of the key with SQL on the database of the records; a database or a
   * measurement not made yet (no record was ever written) reads as no record. InfluxDB 3 answers a
   * query with the points it has acknowledged, so a read right after a write sees it.
   */
  protected override async readRecord(
    native: InfluxDBClient,
    key: string,
  ): Promise<string | undefined> {
    try {
      const rows = await this.collect(
        'get-record',
        native.query(
          `SELECT value FROM ${RECORDS_MEASUREMENT} WHERE key = $key ORDER BY time DESC LIMIT 1`,
          RECORDS_DATABASE,
          { params: { key } },
        ),
      );
      const row: Readonly<Record<string, unknown>> | undefined = rows[0];
      const value = row?.['value'];
      return typeof value === 'string' ? value : undefined;
    } catch (e) {
      if (e instanceof Error && NO_RECORDS.test(e.message)) {
        return undefined;
      }
      throw e;
    }
  }

  /**
   * Writes a point of the key, stamped now, into the database of the records. Plain, with no
   * compare: InfluxDB has no conditional write, so it is safe only for the one process that writes
   * the record (a task of a deploy job). A second write in the same instant replaces the first (the
   * same series and time), so the newest point is always the last write.
   */
  protected override async writeRecord(
    native: InfluxDBClient,
    key: string,
    value: string,
  ): Promise<void> {
    const point = influxLibrary.module.Point.measurement(RECORDS_MEASUREMENT)
      .setTag('key', key)
      .setStringField('value', value)
      .setTimestamp(new Date());
    await native.write([point], RECORDS_DATABASE);
  }

  /**
   * Sets the retention period of the connection's database (InfluxDB 3: `PUT
   * /api/v3/configure/database`), in whole seconds; `keepMs: 0` removes it. A database not made
   * yet (InfluxDB 3 makes it on the first write) is made with the retention. Retention in InfluxDB
   * holds for the whole database, never for one measurement.
   * @throws {DeveloperError} `leyyo.timeseries.retention-scope` for a measurement,
   * `leyyo.timeseries.invalid-policy` for a time that is not whole seconds.
   */
  protected override async applyRetention(
    native: InfluxDBClient,
    retention: TimeseriesRetention,
  ): Promise<void> {
    if (retention.measurement !== undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.retention-scope',
        'InfluxDB keeps one retention for a whole database, not per measurement',
        {
          connection: this.name,
          driver: this.tech,
          measurement: retention.measurement,
          hint: 'The retention period of InfluxDB 3 is a setting of the database; every measurement in it follows it.',
          fix: `Leave measurement out: timeseriesPolicies.retain(db, { keepMs }) sets the database ${this.resolved().database}.\nKeep measurements with another retention in a database of their own (another TimeseriesInflux connection).`,
        },
      );
    }
    if (retention.keepMs % 1000 !== 0) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-policy',
        'InfluxDB keeps a retention in whole seconds',
        {
          connection: this.name,
          driver: this.tech,
          option: 'keepMs',
          hint: 'InfluxDB 3 drops the milliseconds of a retention period; the step would keep points shorter than it says.',
          fix: 'Give keepMs as a multiple of 1000, e.g. 30 * 86_400_000 for 30 days.',
        },
      );
    }
    const db = this.resolved().database;
    const period = retention.keepMs === 0 ? null : `${String(retention.keepMs / 1000)}s`;
    const transport = this._transportOf(native);
    const options = { method: 'PUT', headers: { 'content-type': 'application/json' } };
    try {
      await transport.request(
        '/api/v3/configure/database',
        { db, retention_period: period },
        options,
      );
    } catch (e) {
      const library = influxLibrary.loaded;
      if (library === undefined || !(e instanceof library.HttpError) || e.statusCode !== 404) {
        throw e;
      }
      // The database is made on the first write; a migration may come before it.
      await transport.request(
        '/api/v3/configure/database',
        { db, ...(period === null ? {} : { retention_period: period }) },
        { ...options, method: 'POST' },
      );
    }
  }

  /** InfluxDB 3 Core downsamples only in plugins of its processing engine. */
  protected override policyRefusal(kind: 'retention' | 'downsampling'): {
    readonly hint: string;
    readonly fix: string;
  } {
    return kind === 'downsampling'
      ? {
          hint: 'InfluxDB 3 has no downsampling rule; it downsamples with a Python plugin of its processing engine (a scheduled trigger), which a migration of Leyyo does not install.',
          fix: 'Install the downsampler plugin of the processing engine with influxdb3 create trigger where the server is set up, or aggregate when reading (range with aggregate).',
        }
      : super.policyRefusal(kind);
  }

  /**
   * The HTTP transport of the client: its host, token and TLS options, for the configure API the
   * client has no method for.
   * @throws {DeveloperError} `leyyo.timeseries.influx.no-transport` when a version of the client has
   * none.
   */
  private _transportOf(native: InfluxDBClient): InfluxTransport {
    const transport = (native as unknown as { readonly _transport?: Partial<InfluxTransport> })
      ._transport;
    if (typeof transport?.request !== 'function') {
      throw new DeveloperError(
        'leyyo.timeseries.influx.no-transport',
        'The InfluxDB 3 client has no HTTP transport to send the configure call on',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The retention of a database is set over /api/v3/configure/database, sent on the transport of @influxdata/influxdb3-client (2.x); this version of the client has none.',
          fix: 'Install the version of @influxdata/influxdb3-client that @leyyo/timeseries-influx names, or set the retention with influxdb3 update database --retention-period.',
        },
      );
    }
    return transport as InfluxTransport;
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    // Before the library is loaded no error is one of its classes.
    const library = influxLibrary.loaded;
    if (library !== undefined && e instanceof library.HttpError) {
      // Any other status (a 500, a 502) is a failure of a server that answered: the base's
      // `TimeseriesDatabaseError`, which leaves the connection up.
      return STATUSES[e.statusCode];
    }
    if (library !== undefined && e instanceof library.RequestTimedOutError) {
      return TimeseriesTimeoutError;
    }
    // A socket error, also in the `cause` of a failed fetch or in an aggregate of addresses.
    if (networkErrors.isNetwork(e)) {
      return TimeseriesUnavailableError;
    }
    if (typeof e !== 'object' || e === null || !('code' in e) || typeof e.code !== 'string') {
      return undefined;
    }
    return GRPC_CODES[e.code];
  }

  /** The point of the client: tags, fields by their type, the time. */
  private _pointOf(point: TimeseriesStampedPoint): Point {
    const result = influxLibrary.module.Point.measurement(point.measurement).setTimestamp(
      point.time,
    );
    for (const [key, value] of Object.entries(point.tags ?? {})) {
      result.setTag(key, value);
    }
    for (const [key, value] of Object.entries(point.fields)) {
      if (typeof value === 'number') {
        result.setFloatField(key, value);
      } else if (typeof value === 'bigint') {
        result.setIntegerField(key, value);
      } else if (typeof value === 'boolean') {
        result.setBooleanField(key, value);
      } else {
        result.setStringField(key, value);
      }
    }
    return result;
  }

  /**
   * The named parameters of a query.
   * @throws {DeveloperError} `leyyo.timeseries.influx.positional-params`.
   */
  private _paramsOf(params: TimeseriesParams): Record<string, QParamType> {
    if (Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.timeseries.influx.positional-params',
        'InfluxDB takes named parameters ($name) as an object',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'InfluxDB 3 SQL and InfluxQL bind parameters by name, never by position.',
          fix: "Name the parameters in the query and pass an object: query('SELECT * FROM cpu WHERE host = $host', { host }).",
        },
      );
    }
    return params as Record<string, QParamType>;
  }
}

/** A time of a row in milliseconds: a `Date`, nanoseconds as a `bigint`, or a number. */
function msOf(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value / 1_000_000n) : Number(value);
}
