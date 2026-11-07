import { container, DeveloperError, Token } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlQueryError,
  SqlUnavailableError,
  sqls,
} from '@leyyo/sql';
import { PostgresDatabase } from '@leyyo/sql-postgres';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabase,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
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

/** The pg pool of a PostgreSQL database. */
type PgPool = PostgresDatabase['native'];

/** The options of `.postgres(...)`. */
export interface PostgresTimeseriesOptions {
  /** The column of the time in every table; `time` when missing. */
  readonly timeColumn?: string;
}

/** Options a PostgreSQL time series setup collects, by setup method. */
export interface PostgresTimeseriesSetupOptions extends TimeseriesSetupOptions {
  readonly database?: string | Token<PostgresDatabase> | PostgresDatabase;
  readonly postgres?: PostgresTimeseriesOptions;
}

/**
 * The setup of `PostgresTimeseries`: `.database(...)`, `.postgres(...)`, `.timeseries(...)`,
 * `.attach()`; all optional.
 */
export class PostgresTimeseriesSetup extends TimeseriesSetup<
  PostgresTimeseries,
  PostgresTimeseriesSetupOptions
> {
  /**
   * The database of `@leyyo/sql-postgres` it works on, by its name, a DI token or itself
   * (`prv.6.3`); `default` when left out.
   */
  database(database: string | Token<PostgresDatabase> | PostgresDatabase): this {
    return this.set('database', database);
  }

  /** How points become rows. */
  postgres(options: PostgresTimeseriesOptions): this {
    return this.set('postgres', options);
  }
}

/** The error classes of `@leyyo/sql`, as the classes of this package. */
const SQL_CLASSES: readonly (readonly [unknown, TimeseriesErrorClass])[] = [
  [SqlUnavailableError, TimeseriesUnavailableError],
  [SqlAuthenticationError, TimeseriesAuthenticationError],
  [SqlQueryError, TimeseriesQueryError],
  [SqlConstraintError, TimeseriesQueryError],
];

/** A table name and a column of it, quoted: `"metrics"."cpu"`, `"host"`. */
function quote(name: string): string {
  return name
    .split('.')
    .map((i) => `"${i.replaceAll('"', '""')}"`)
    .join('.');
}

/**
 * Time series in PostgreSQL tables, TimescaleDB's hypertables or plain ones, over a database of
 * `@leyyo/sql-postgres`: `PostgresTimeseries.create('metrics').database('main').attach()`. A
 * point is a row of the table named by its measurement (`schema.table` allowed): the time in
 * `time`, every tag and field in the column of its name. The application creates the tables
 * (`SELECT create_hypertable(...)` for TimescaleDB); a missing table or column is a
 * `TimeseriesQueryError`. Queries are SQL with positional parameters (`$1`), run on the
 * database's pool, which belongs to its own host: closing this connection leaves it open.
 */
export class PostgresTimeseries extends TimeseriesDatabase<PgPool> {
  private readonly _database: string | Token<PostgresDatabase> | PostgresDatabase | undefined;
  private readonly _timeColumn: string;
  private _resolved: PostgresDatabase | undefined;

  /** The setup of a PostgreSQL time series connection. */
  static create(name?: string): PostgresTimeseriesSetup {
    return new PostgresTimeseriesSetup(name, (o, n) => new PostgresTimeseries(n, o), []);
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<PostgresTimeseriesSetupOptions>,
  ) {
    super('postgres', name, options.timeseries);
    this._database = options.database;
    this._timeColumn = options.postgres?.timeColumn ?? 'time';
  }

  /** The database of `@leyyo/sql-postgres` it works on, once it is open. */
  get database(): PostgresDatabase | undefined {
    return this._resolved;
  }

  /**
   * Resolves the database and opens it when it is not.
   * @throws {DeveloperError} `leyyo.sql.not-found` and the other checks of `sqls.get`,
   * `leyyo.timeseries.postgres.not-a-postgres-database` for a token of something else.
   */
  protected async open(): Promise<PgPool> {
    const database = this._resolve();
    try {
      await database.connect();
    } catch (e) {
      throw this._fromSql(e, 'connect');
    }
    this._resolved = database;
    return database.native;
  }

  protected shut(): Promise<void> {
    this._resolved = undefined;
    return Promise.resolve();
  }

  protected async sendPing(native: PgPool): Promise<void> {
    await native.query('SELECT 1');
  }

  protected async append(native: PgPool, points: readonly TimeseriesStampedPoint[]): Promise<void> {
    for (const [statement, values] of this._insertsOf(points)) {
      await native.query(statement, values);
    }
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** SQL on the database's pool; buckets of epoch milliseconds, so plain PostgreSQL works too. */
  protected async fetch(native: PgPool, range: TimeseriesRange): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const field = quote(range.field);
    const time = quote(this._timeColumn);
    const values: unknown[] = [range.from, range.to];
    const where = [
      `${time} >= $1`,
      `${time} < $2`,
      `${field} IS NOT NULL`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => {
        values.push(v);
        return `${quote(k)} = $${String(values.length)}`;
      }),
    ].join(' AND ');
    const aggregate = range.aggregate;
    const every = String(aggregate?.everyMs ?? 1);
    const bucket =
      aggregate === undefined
        ? time
        : `to_timestamp(floor(extract(epoch from ${time}) * 1000 / ${every}) * ${every} / 1000.0)`;
    const value =
      aggregate === undefined
        ? field
        : aggregate.fn === 'first'
          ? `(array_agg(${field} ORDER BY ${time}))[1]`
          : aggregate.fn === 'last'
            ? `(array_agg(${field} ORDER BY ${time} DESC))[1]`
            : `${aggregate.fn}(${field})`;
    const columns = [
      `${bucket} AS "__t"`,
      `${value} AS "__v"`,
      ...groupBy.map((g, index) => `${quote(g)} AS "__g${String(index)}"`),
    ];
    const positions = [1, ...groupBy.map((_, index) => index + 3)].map(String);
    const sql = `SELECT ${columns.join(', ')} FROM ${quote(range.measurement)} WHERE ${where}${
      aggregate === undefined ? '' : ` GROUP BY ${positions.join(', ')}`
    }`;
    const result = await native.query<Record<string, unknown>>(sql, values);
    return result.rows.map((row) => ({
      time: row['__t'] as Date,
      value: Number(row['__v']),
      tags: Object.fromEntries(
        groupBy.map((g, index) => [g, stringOf(row[`__g${String(index)}`])]),
      ),
    }));
  }

  protected async run<R>(
    native: PgPool,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.timeseries.postgres.named-params',
        'PostgreSQL takes positional parameters ($1, $2, ...) as an array',
        { database: this.name },
      );
    }
    const result = await native.query(
      text,
      params === undefined ? undefined : [...(params as readonly unknown[])],
    );
    return { rows: result.rows as R[] };
  }

  /** The class of `@leyyo/sql-postgres`'s mapping, as a class of this package. */
  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    const mapped = this._resolved?.mapError(e);
    return SQL_CLASSES.find(([sql]) => mapped instanceof (sql as typeof SqlQueryError))?.[1];
  }

  /**
   * One INSERT per measurement and set of columns, with its values.
   * @returns `[statement, values]` pairs.
   */
  private _insertsOf(points: readonly TimeseriesStampedPoint[]): [string, unknown[]][] {
    const groups = new Map<string, { table: string; columns: string[]; rows: unknown[][] }>();
    for (const point of points) {
      const tags = Object.entries(point.tags ?? {});
      const fields = Object.entries(point.fields).map(([k, v]): [string, unknown] => [
        k,
        typeof v === 'bigint' ? v.toString() : v,
      ]);
      const entries: [string, unknown][] = [[this._timeColumn, point.time], ...tags, ...fields];
      const columns = entries.map(([k]) => k);
      const key = `${point.measurement}\u0000${columns.join('\u0000')}`;
      let group = groups.get(key);
      if (group === undefined) {
        group = { table: point.measurement, columns, rows: [] };
        groups.set(key, group);
      }
      group.rows.push(entries.map(([, v]) => v));
    }
    return [...groups.values()].map((g) => {
      const width = g.columns.length;
      const tuples = g.rows.map(
        (_, row) =>
          `(${g.columns.map((__, column) => `$${String(row * width + column + 1)}`).join(', ')})`,
      );
      const statement = `INSERT INTO ${quote(g.table)} (${g.columns.map(quote).join(', ')}) VALUES ${tuples.join(', ')}`;
      return [statement, g.rows.flat()];
    });
  }

  /** An error of the database's own `connect`, as a class of this package. */
  private _fromSql(e: unknown, op: string): unknown {
    if (e instanceof DeveloperError) {
      return e;
    }
    const cls =
      SQL_CLASSES.find(([sql]) => e instanceof (sql as typeof SqlQueryError))?.[1] ??
      TimeseriesDatabaseError;
    return cls.from(e, { database: this.name, op });
  }

  private _resolve(): PostgresDatabase {
    const given = this._database;
    if (given === undefined || typeof given === 'string') {
      return sqls.get(PostgresDatabase, given);
    }
    const value: unknown = given instanceof Token ? container.get(given) : given;
    if (!(value instanceof PostgresDatabase)) {
      throw new DeveloperError(
        'leyyo.timeseries.postgres.not-a-postgres-database',
        'Only a database of @leyyo/sql-postgres can carry the time series',
        { database: this.name, ...(given instanceof Token ? { token: given.toString() } : {}) },
      );
    }
    return value;
  }
}

/** A tag value of a row: the string, or `''` for a missing tag. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
