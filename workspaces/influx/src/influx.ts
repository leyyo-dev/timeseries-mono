import { DeveloperError } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabase,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesParams,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';
import {
  HttpError,
  InfluxDBClient,
  Point,
  RequestTimedOutError,
  type ClientOptions,
  type QParamType,
} from '@influxdata/influxdb3-client';

/** Options an InfluxDB setup collects, by setup method. */
export interface InfluxSetupOptions extends TimeseriesSetupOptions {
  readonly influx?: ClientOptions;
}

/** The setup of `InfluxTimeseries`: `.influx(...)`, `.timeseries(...)`, `.attach()`. */
export class InfluxSetup extends TimeseriesSetup<InfluxTimeseries, InfluxSetupOptions> {
  /**
   * The options of the InfluxDB 3 client, passed through: `host`, `token`, `database` (required),
   * the timeouts, `queryOptions` (`{ type: 'influxql' }` for InfluxQL), `writeOptions`.
   */
  influx(options: ClientOptions): this {
    return this.set('influx', options);
  }
}

/** HTTP statuses of the write API, by class. */
const STATUSES: Readonly<Record<number, TimeseriesErrorClass>> = {
  400: TimeseriesQueryError,
  401: TimeseriesAuthenticationError,
  403: TimeseriesAuthenticationError,
  404: TimeseriesQueryError,
  413: TimeseriesQueryError,
  422: TimeseriesQueryError,
  429: TimeseriesQuotaError,
};

/** gRPC status names of the query API (Arrow Flight, the `code` of its `RpcError`), by class. */
const GRPC_CODES: Readonly<Record<string, TimeseriesErrorClass>> = {
  INVALID_ARGUMENT: TimeseriesQueryError,
  NOT_FOUND: TimeseriesQueryError,
  DEADLINE_EXCEEDED: TimeseriesUnavailableError,
  UNAVAILABLE: TimeseriesUnavailableError,
  PERMISSION_DENIED: TimeseriesAuthenticationError,
  UNAUTHENTICATED: TimeseriesAuthenticationError,
  RESOURCE_EXHAUSTED: TimeseriesQuotaError,
};

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

/**
 * An InfluxDB database through the InfluxDB 3 client:
 * `InfluxTimeseries.create('metrics').influx({ host, token, database }).attach()`. Points are
 * written with the line protocol (v2 and v3 servers); a `number` is a float field, a `bigint` an
 * integer field. Queries are SQL by default, InfluxQL with `queryOptions: { type: 'influxql' }`,
 * both over Arrow Flight (InfluxDB 3 only); parameters are named (`$host`) and given as an object.
 */
export class InfluxTimeseries extends TimeseriesDatabase<InfluxDBClient> {
  private readonly _options: ClientOptions;
  private readonly _database: string;

  /** The setup of an InfluxDB database. */
  static create(name?: string): InfluxSetup {
    return new InfluxSetup(name, (o, n) => new InfluxTimeseries(n, o), ['influx']);
  }

  /** @throws {DeveloperError} `leyyo.timeseries.influx.missing-database`. */
  protected constructor(name: string | undefined, options: Readonly<InfluxSetupOptions>) {
    super('influx', name, options.timeseries);
    // attach() checks that .influx(...) was called.
    this._options = options.influx ?? { host: '' };
    const database = this._options.database;
    if (database === undefined || database === '') {
      throw new DeveloperError(
        'leyyo.timeseries.influx.missing-database',
        'An InfluxDB connection needs the database in .influx({ database })',
        { database: this.name },
      );
    }
    this._database = database;
  }

  protected async open(): Promise<InfluxDBClient> {
    const client = new InfluxDBClient({ ...this._options });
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
      this._database,
    );
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** SQL over Arrow Flight; buckets with `date_bin`, aligned to the epoch. */
  protected async fetch(
    native: InfluxDBClient,
    range: TimeseriesRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const field = quote(range.field);
    const params: Record<string, QParamType> = {};
    const where = [
      `time >= to_timestamp('${range.from.toISOString()}')`,
      `time < to_timestamp('${range.to.toISOString()}')`,
      `${field} IS NOT NULL`,
      ...Object.entries(range.where ?? {}).map(([k, v], index) => {
        params[`w${String(index)}`] = v;
        return `${quote(k)} = $w${String(index)}`;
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
      ...groupBy.map((g, index) => `${quote(g)} AS "__g${String(index)}"`),
    ];
    const groups = [time, ...groupBy.map(quote)];
    const sql = `SELECT ${columns.join(', ')} FROM ${quote(range.measurement)} WHERE ${where}${
      aggregate === undefined ? '' : ` GROUP BY ${groups.join(', ')}`
    }`;
    const rows: TimeseriesRangeRow[] = [];
    const options = Object.keys(params).length === 0 ? undefined : { params };
    for await (const row of native.query(sql, this._database, options)) {
      rows.push({
        time: new Date(msOf(row['__t'])),
        value: Number(row['__v']),
        tags: Object.fromEntries(
          groupBy.map((g, index) => [g, stringOf(row[`__g${String(index)}`])]),
        ),
      });
    }
    return rows;
  }

  protected async run<R>(
    native: InfluxDBClient,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    const rows: R[] = [];
    const options = params === undefined ? undefined : { params: this._paramsOf(params) };
    for await (const row of native.query(text, this._database, options)) {
      rows.push(row as R);
    }
    return { rows };
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (e instanceof HttpError) {
      return (
        STATUSES[e.statusCode] ?? (e.statusCode >= 500 ? TimeseriesUnavailableError : undefined)
      );
    }
    if (e instanceof RequestTimedOutError) {
      return TimeseriesUnavailableError;
    }
    if (typeof e !== 'object' || e === null || !('code' in e) || typeof e.code !== 'string') {
      return undefined;
    }
    return (
      GRPC_CODES[e.code] ?? (NETWORK_CODES.has(e.code) ? TimeseriesUnavailableError : undefined)
    );
  }

  /** The point of the client: tags, fields by their type, the time. */
  private _pointOf(point: TimeseriesStampedPoint): Point {
    const result = Point.measurement(point.measurement).setTimestamp(point.time);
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
        { database: this.name },
      );
    }
    return params as Record<string, QParamType>;
  }
}

/** A name quoted for SQL. */
function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** A time of a row in milliseconds: a `Date`, nanoseconds as a `bigint`, or a number. */
function msOf(value: unknown): number {
  if (value instanceof Date) {
    return value.getTime();
  }
  return typeof value === 'bigint' ? Number(value / 1_000_000n) : Number(value);
}

/** A tag value of a row: the string, or `''` for a missing tag. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
