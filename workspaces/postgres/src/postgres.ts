import { DeveloperError, type HookSet } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  sqls,
} from '@leyyo/sql';
import { SqlPostgres, type SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { pg } from '@leyyo/sql-postgres/sdk';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  TimeseriesDatabaseError,
  timeseriesDriverTool,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  type TimeseriesParams,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import {
  TimeseriesPostgresConfig,
  type TimeseriesPostgresOptions,
} from './config/postgres.config.ts';

/** The pg pool of a PostgreSQL database. */
type PgPool = SqlPostgres['native'];

/**
 * The setup of `TimeseriesPostgres`: `.configure(...)` and `.attach()`; it takes no `.native(...)`.
 */
export class TimeseriesPostgresSetup extends TimeseriesSetup<
  TimeseriesPostgres,
  TimeseriesPostgresOptions
> {}

/**
 * SQLSTATEs of a statement that ran out of time: canceled by `statement_timeout` (57014), a lock
 * not available in time (55P03), a deadlock (40P01).
 */
const TIMEOUT_STATES = new Set(['57014', '55P03', '40P01']);

/**
 * SQLSTATEs of a server that answered but has no room for the call now (class 53, insufficient
 * resources): too many connections (53300) and a configured limit (53400) are a quota; a full disk
 * or memory a failure of the database. Neither takes the connection down (`dsr.10.1`, `dsr.10.2`).
 */
const QUOTA_STATES = new Set(['53300', '53400']);

/** The error classes of `@leyyo/sql`, as the classes of this package. */
const SQL_CLASSES: readonly (readonly [unknown, TimeseriesErrorClass])[] = [
  [SqlUnavailableError, TimeseriesUnavailableError],
  // A wait for a free client of the pool, or a statement, that ran out of its time.
  [SqlTimeoutError, TimeseriesTimeoutError],
  [SqlDeadlockError, TimeseriesTimeoutError],
  [SqlAuthenticationError, TimeseriesAuthenticationError],
  [SqlQueryError, TimeseriesQueryError],
  // The package has no conflict class: a duplicate key and a failed integrity rule are both
  // faults of the statement.
  [SqlDuplicateError, TimeseriesQueryError],
  [SqlIntegrityError, TimeseriesQueryError],
];

/** The table of the records (`getRecord`, `setRecordIf`), in the schema of the search path. */
const RECORDS = 'leyyo_timeseries_records';

/**
 * SQLSTATEs of a `CREATE TABLE IF NOT EXISTS` that raced another process making the same table:
 * the table exists (42P07) or its type's name was taken in the catalog (23505).
 */
const CREATE_RACE_STATES = new Set(['42P07', '23505']);

/** A table name and a column of it, quoted: `"metrics"."cpu"`, `"host"`. */
function quote(name: string): string {
  return name
    .split('.')
    .map((i) => `"${i.replaceAll('"', '""')}"`)
    .join('.');
}

/**
 * Time series in PostgreSQL tables, TimescaleDB's hypertables or plain ones, over a connection of
 * `@leyyo/sql-postgres`: `TimeseriesPostgres.create().configure(TIMESERIES_POSTGRES_CONFIG).attach()`
 * reads `TIMESERIES_POSTGRES_*`, `.configure({ host, database, user, password })` takes the
 * options. When it opens (on its first call, at bootstrap when eager) it shares an attached `SqlPostgres` with the same connection parameters (and
 * no `.native(...)`), or opens one of its own, which it closes with itself. A point is a row of the table named by its measurement (`schema.table` allowed): the time in
 * `time`, every tag and field in the column of its name. The application creates the tables
 * (`SELECT create_hypertable(...)` for TimescaleDB); a missing table or column is a
 * `TimeseriesQueryError`. Queries are SQL with positional parameters (`$1`), run on the
 * pool.
 */
export class TimeseriesPostgres extends TimeseriesBase<PgPool, TimeseriesPostgresOptions> {
  private _database: SqlPostgres | undefined;
  private _isOwned = false;

  /** The setup of a PostgreSQL time series connection. */
  static create(name?: string): TimeseriesPostgresSetup {
    return new TimeseriesPostgresSetup(
      name,
      (settings, n, _library, hooks) => new TimeseriesPostgres(n, settings, hooks),
      TimeseriesPostgresConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesPostgresOptions, TimeseriesPostgresOptions>,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('postgres', name, settings, undefined, hooks);
  }

  /** The connection of `@leyyo/sql-postgres` it works on, its own or a shared one, once it is open. */
  get database(): SqlPostgres | undefined {
    return this._database;
  }

  /**
   * Shares an attached PostgreSQL connection with the same parameters, or opens one of its own.
   * @throws {DeveloperError} `leyyo.timeseries.ambiguous-share` when several attached connections
   * match.
   */
  protected async open(): Promise<PgPool> {
    const own = SqlPostgres.create(this.name).configure(this._serverOf()).$leyyo.build();
    const attached = sqls.list().filter((d): d is SqlPostgres => d instanceof SqlPostgres);
    const shared = this.shareOf(own, attached, 'sql');
    const database = shared ?? own;
    try {
      // A shared connection may not be open yet when this host starts first; opening it again is
      // nothing, and its own host closes it.
      await database.connect();
    } catch (e) {
      throw this._fromSql(e, 'connect');
    }
    this._database = database;
    this._isOwned = shared === undefined;
    return database.native;
  }

  protected async shut(): Promise<void> {
    const database = this._database;
    const isOwned = this._isOwned;
    this._database = undefined;
    this._isOwned = false;
    if (isOwned) {
      await database?.close();
    }
  }

  protected async sendPing(native: PgPool): Promise<void> {
    await native.query('SELECT 1');
  }

  protected async append(native: PgPool, points: readonly TimeseriesStampedPoint[]): Promise<void> {
    const inserts = this._insertsOf(points);
    if (this._statementLimit() === undefined) {
      for (const [statement, values] of inserts) {
        await native.query(statement, values);
      }
      return;
    }
    await this._limited(native, async (client) => {
      for (const [statement, values] of inserts) {
        await client.query(statement, values);
      }
    });
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** SQL on the database's pool; buckets of epoch milliseconds, so plain PostgreSQL works too. */
  protected async fetch(
    native: PgPool,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const field = quote(range.field);
    const time = quote(this._timeColumn());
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
    } LIMIT ${String(this.maxRows + 1)}`;
    const rows = await this._rowsOf(native, 'range', sql, values);
    return rows.map((row) => ({
      time: row['__t'] as Date,
      value: Number(row['__v']),
      tags: Object.fromEntries(
        groupBy.map((g, index) => [g, timeseriesDriverTool.stringOf(row[`__g${String(index)}`])]),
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
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PostgreSQL binds parameters by position ($1, $2, ...), never by name.',
          fix: "Number the parameters in the query and pass an array: query('SELECT * FROM cpu WHERE host = $1', [host]).",
        },
      );
    }
    const rows = await this._rowsOf(
      native,
      'query',
      text,
      params === undefined ? undefined : [...(params as readonly unknown[])],
    );
    return { rows: rows as R[] };
  }

  /** Makes the table of the records when it is missing; another process making it too is fine. */
  protected override async prepareRecords(native: PgPool): Promise<void> {
    try {
      await native.query(
        `CREATE TABLE IF NOT EXISTS ${quote(RECORDS)} (key text PRIMARY KEY, value text NOT NULL)`,
      );
    } catch (e) {
      const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
      if (typeof code !== 'string' || !CREATE_RACE_STATES.has(code)) {
        throw e;
      }
    }
  }

  /** Reads the record's row by its primary key; a committed write is seen at once. */
  protected override async readRecord(native: PgPool, key: string): Promise<string | undefined> {
    const result = await native.query<{ value: string }>(
      `SELECT value FROM ${quote(RECORDS)} WHERE key = $1`,
      [key],
    );
    return result.rows[0]?.value;
  }

  /**
   * Writes a record in one statement, by its row count: a create is `INSERT ... ON CONFLICT DO
   * NOTHING`, which the primary key lets only one taker win; a change or a removal is an `UPDATE` /
   * `DELETE` on the key and the value expected. Such a statement locks the row, and one that waited
   * for another's lock checks the value again on the row that one left, so it writes nothing when
   * the value changed meanwhile.
   */
  protected override async writeRecordIf(
    native: PgPool,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    const table = quote(RECORDS);
    if (expected === undefined) {
      if (next === undefined) {
        return (await this.readRecord(native, key)) === undefined;
      }
      const result = await native.query(
        `INSERT INTO ${table} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [key, next],
      );
      return result.rowCount === 1;
    }
    const result =
      next === undefined
        ? await native.query(`DELETE FROM ${table} WHERE key = $1 AND value = $2`, [key, expected])
        : await native.query(`UPDATE ${table} SET value = $3 WHERE key = $1 AND value = $2`, [
            key,
            expected,
            next,
          ]);
    return result.rowCount === 1;
  }

  /**
   * Runs a query on a client of the pool, counting its rows as they arrive: one more than
   * `maxRows` stops the call with `TimeseriesTooManyRowsError` and destroys the client, which ends
   * the transfer, so at most `maxRows + 1` rows are ever held instead of the whole result.
   */
  private async _rowsOf(
    pool: pg.Pool,
    op: string,
    text: string,
    values?: unknown[],
  ): Promise<Record<string, unknown>[]> {
    type Row = pg.QueryResult<Record<string, unknown>>;
    // Loaded already: the pool of SqlPostgres is open, so this import only hands over pg.
    const sdk = await import('@leyyo/sql-postgres/sdk');
    return this._limited(pool, async (client) => {
      const max = this.maxRows;
      let count = 0;
      const result = await new Promise<Row | Row[]>((resolve, reject) => {
        // A callback, not the events: with query_timeout pg reports errors only to a callback.
        const query = new sdk.pg.Query<Record<string, unknown>>(text, values, (e, answer) => {
          // pg answers a success with a null error.
          if (e instanceof Error) {
            reject(e);
          } else {
            resolve(answer);
          }
        });
        query.on('row', () => {
          count++;
          if (count === max + 1) {
            reject(this.tooManyRows(op));
          }
        });
        client.query(query);
      });
      // Several statements in one text give a result each.
      return Array.isArray(result) ? result.flatMap((r) => r.rows) : result.rows;
    });
  }

  /**
   * Runs `work` on one client of the pool. When the limit of the call is shorter than the pool's
   * `statement_timeout`, the client's session takes the call's limit first and gets the pool's
   * back after (`RESET`), so the server cancels a statement when the call gives up instead of
   * running it on. A session setting, not `SET LOCAL` in a transaction: a query of the application
   * may hold its own `BEGIN` / `COMMIT` or a statement that cannot run in a transaction (`VACUUM`).
   * A client that failed, or whose reset failed, is destroyed, never given out again.
   */
  private async _limited<T>(
    pool: pg.Pool,
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    const limit = this._statementLimit();
    let value: T;
    try {
      if (limit !== undefined) {
        await client.query(`SET statement_timeout = ${String(limit)}`);
      }
      value = await work(client);
    } catch (e) {
      // A client left in the middle of a query is not reused.
      client.release(true);
      throw e;
    }
    if (limit === undefined) {
      client.release();
      return value;
    }
    try {
      await client.query('RESET statement_timeout');
      client.release();
    } catch {
      // The work is done; the client, still on the call's limit, is dropped instead of reused.
      client.release(true);
    }
    return value;
  }

  /**
   * The `statement_timeout` a call sets for itself: its limit (`timeoutMs`) when that is shorter
   * than the pool's (`statementTimeoutMs`, 5 minutes by default, `0` none); `undefined` when the
   * pool's own cancels the statement in time, or when the call has no limit (`timeoutMs: 0`), which
   * keeps the pool's.
   */
  private _statementLimit(): number | undefined {
    const limit = this.callTimeoutMs;
    if (limit === 0) {
      return undefined;
    }
    const pool = this.resolved().statementTimeoutMs ?? SQL_TIMEOUT_DEFAULTS.statementMs;
    return pool > 0 && pool <= limit ? undefined : limit;
  }

  /** The class of `@leyyo/sql-postgres`'s mapping, as a class of this package. */
  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    if (typeof code === 'string' && TIMEOUT_STATES.has(code)) {
      return TimeseriesTimeoutError;
    }
    if (typeof code === 'string' && code.startsWith('53')) {
      return QUOTA_STATES.has(code) ? TimeseriesQuotaError : TimeseriesDatabaseError;
    }
    const mapped = this._database?.mapError(e);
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
      const entries: [string, unknown][] = [[this._timeColumn(), point.time], ...tags, ...fields];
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
    return cls.from(e, { connection: this.name, driver: this.tech, op });
  }

  /** The column of the time in every table. */
  private _timeColumn(): string {
    return this.resolved().timeColumn ?? 'time';
  }

  /** The connection parameters of the options: those of `@leyyo/sql-postgres` (`dsr.5.5`). */
  private _serverOf(): SqlPostgresOptions {
    const o = this.resolved();
    return {
      host: o.host,
      port: o.port,
      database: o.database,
      user: o.user,
      password: o.password,
      pool: o.pool,
      connectTimeoutMs: o.connectTimeoutMs,
      statementTimeoutMs: o.statementTimeoutMs,
      ssl: o.ssl,
      // The exception from the transport policy (common-1660), checked by SqlPostgres.
      insecure: o.insecure,
    };
  }
}
