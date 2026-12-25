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
  type TimeseriesDownsampling,
  type TimeseriesRetention,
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

/** The most parameters of one statement: the protocol of PostgreSQL counts them in 16 bits. */
const MAX_PARAMETERS = 65_535;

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

/** How long past the call's limit a client may wait for the server to cancel its statement. */
const SILENT_SERVER_MS = 5000;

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
  /**
   * The connection of each pool it opened, and whether it is its own: by the pool, so one that
   * opens late, after its caller gave up, never takes the place of the live one.
   */
  private readonly _databases = new WeakMap<
    PgPool,
    { readonly database: SqlPostgres; readonly isOwned: boolean }
  >();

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
    return this.isConnected ? this._databases.get(this.native)?.database : undefined;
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
    const pool = database.native;
    this._databases.set(pool, { database, isOwned: shared === undefined });
    return pool;
  }

  protected async shut(native: PgPool): Promise<void> {
    const opened = this._databases.get(native);
    if (opened?.isOwned === true) {
      await opened.database.close();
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
    let isReleased = false;
    const release = (isLost: boolean): void => {
      if (!isReleased) {
        isReleased = true;
        clearTimeout(silent);
        client.release(isLost);
      }
    };
    // A server that fell silent cancels nothing: the client is dropped a while after the call gave
    // up, else it kept its place of the pool until the pool's own limit.
    const silent =
      limit === undefined
        ? undefined
        : setTimeout(() => {
            release(true);
          }, limit + SILENT_SERVER_MS);
    let value: T;
    try {
      if (limit !== undefined) {
        await client.query(`SET statement_timeout = ${String(limit)}`);
      }
      value = await work(client);
    } catch (e) {
      // A client left in the middle of a query is not reused.
      release(true);
      throw e;
    }
    if (limit === undefined) {
      release(false);
      return value;
    }
    try {
      await client.query('RESET statement_timeout');
      release(false);
    } catch {
      // The work is done; the client, still on the call's limit, is dropped instead of reused.
      release(true);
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

  /**
   * Sets the retention policy of a measurement's hypertable (TimescaleDB `add_retention_policy`;
   * `keepMs: 0` removes it); the step may run again, it replaces the policy. The continuous
   * aggregates of the table (`applyDownsampling`) get a refresh window that ends one bucket inside
   * the new retention, since a refresh over points the retention dropped would drop their buckets
   * too.
   * @throws {DeveloperError} `leyyo.timeseries.no-retention` on PostgreSQL without TimescaleDB,
   * `leyyo.timeseries.retention-scope` without a measurement, `leyyo.timeseries.invalid-policy`
   * for a retention shorter than four buckets of a continuous aggregate of the table.
   */
  protected override async applyRetention(
    native: PgPool,
    retention: TimeseriesRetention,
  ): Promise<void> {
    const measurement = retention.measurement;
    if (measurement === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.retention-scope',
        'TimescaleDB keeps a retention per hypertable: name the measurement',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The points of a measurement are a hypertable; add_retention_policy is set for each table, not for the database.',
          fix: "Name the measurement: timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs }), one step per table.",
        },
      );
    }
    if (!(await this._hasTimescale(native, 'retention'))) {
      throw new DeveloperError(
        'leyyo.timeseries.no-retention',
        `PostgreSQL (${this.name}) has no TimescaleDB, so no retention policy`,
        {
          connection: this.name,
          driver: this.tech,
          measurement,
          hint: 'A retention policy is a job of TimescaleDB (add_retention_policy); plain PostgreSQL has no job that drops old rows.',
          fix: 'Install TimescaleDB on the server (CREATE EXTENSION timescaledb) and make the table a hypertable, or drop old rows from a scheduled job (DELETE ... WHERE time < now() - interval).',
        },
      );
    }
    const table = quote(measurement);
    const aggregates = await this._rowsOf(
      native,
      'retention',
      `SELECT ca.view_schema AS "schema", ca.view_name AS "view", j.schedule_interval::text AS "schedule",
        extract(epoch FROM (j.config->>'end_offset')::interval) * 1000 AS "endMs",
        extract(epoch FROM (j.config->>'start_offset')::interval) * 1000 AS "startMs"
      FROM timescaledb_information.continuous_aggregates ca
      JOIN timescaledb_information.jobs j ON j.proc_name = 'policy_refresh_continuous_aggregate'
        AND j.hypertable_schema = ca.view_schema AND j.hypertable_name = ca.view_name
      WHERE format('%I.%I', ca.hypertable_schema, ca.hypertable_name)::regclass = $1::regclass`,
      [table],
    );
    const keepMs = retention.keepMs;
    if (keepMs > 0) {
      for (const row of aggregates) {
        this._checkWindow(keepMs, Number(row['endMs']), measurement, String(row['view']));
      }
    }
    await this._rowsOf(
      native,
      'retention',
      'SELECT remove_retention_policy($1::regclass, if_exists => true)',
      [table],
    );
    if (keepMs === 0) {
      return;
    }
    await this._rowsOf(
      native,
      'retention',
      'SELECT add_retention_policy($1::regclass, drop_after => $2::interval)',
      [table, `${String(keepMs)} milliseconds`],
    );
    for (const row of aggregates) {
      const endMs = Number(row['endMs']);
      const startMs = row['startMs'] === null ? undefined : Number(row['startMs']);
      if (startMs !== undefined && startMs <= keepMs - endMs) {
        continue;
      }
      const view = `${quote(String(row['schema']))}.${quote(String(row['view']))}`;
      await this._refreshPolicy(native, view, keepMs - endMs, endMs, String(row['schedule']));
    }
  }

  /**
   * Makes a continuous aggregate `into` of buckets of `everyMs` (`time_bucket` from the epoch),
   * with the `tags` as its keys, refreshed every bucket by a policy, and its retention from
   * `keepMs`. The refresh window reaches back to the table's retention less one bucket (all of the
   * table without one), so it never refreshes over dropped points. The view of an existing name is
   * left as it is (a changed rule is a new `into`); its retention follows `keepMs`.
   * @throws {DeveloperError} `leyyo.timeseries.no-downsampling` on PostgreSQL without TimescaleDB,
   * `leyyo.timeseries.downsampling-tags` for `tags: 'all'`, `leyyo.timeseries.invalid-policy` when
   * the table's retention is shorter than four buckets.
   */
  protected override async applyDownsampling(
    native: PgPool,
    rule: TimeseriesDownsampling,
  ): Promise<void> {
    const tags = rule.tags;
    if (tags === 'all') {
      throw new DeveloperError(
        'leyyo.timeseries.downsampling-tags',
        "TimescaleDB needs the tags of a downsampled measurement by name, not 'all'",
        {
          connection: this.name,
          driver: this.tech,
          measurement: rule.measurement,
          into: rule.into,
          hint: 'A continuous aggregate groups by the columns it names; the driver cannot tell the tag columns of a table from its fields.',
          fix: "List the tags the buckets keep: tags: ['host', 'region'] (or [] for one series of the whole measurement).",
        },
      );
    }
    if (!(await this._hasTimescale(native, 'downsampling'))) {
      throw new DeveloperError(
        'leyyo.timeseries.no-downsampling',
        `PostgreSQL (${this.name}) has no TimescaleDB, so no continuous aggregate`,
        {
          connection: this.name,
          driver: this.tech,
          measurement: rule.measurement,
          hint: 'Downsampling is a continuous aggregate of TimescaleDB, refreshed by its jobs; plain PostgreSQL has neither.',
          fix: 'Install TimescaleDB on the server (CREATE EXTENSION timescaledb) and make the table a hypertable, or fill a coarser table from a scheduled job (INSERT ... SELECT ... GROUP BY).',
        },
      );
    }
    const table = quote(rule.measurement);
    const time = quote(this._timeColumn());
    const every = String(rule.everyMs);
    const valueOf = (field: string): string =>
      rule.fn === 'first' || rule.fn === 'last'
        ? `${rule.fn}(${quote(field)}, ${time})`
        : `${rule.fn}(${quote(field)})`;
    const columns = [
      `time_bucket(INTERVAL '${every} milliseconds', ${time}, origin => 'epoch'::timestamptz) AS ${time}`,
      ...tags.map((t) => quote(t)),
      ...rule.fields.map((f) => `${valueOf(f)} AS ${quote(f)}`),
    ];
    const groups = ['1', ...tags.map((t) => quote(t))];
    const kept = await this._rowsOf(
      native,
      'downsampling',
      `SELECT extract(epoch FROM (config->>'drop_after')::interval) * 1000 AS "keepMs"
      FROM timescaledb_information.jobs WHERE proc_name = 'policy_retention'
        AND format('%I.%I', hypertable_schema, hypertable_name)::regclass = $1::regclass`,
      [table],
    );
    const tableKeepMs = kept[0] === undefined ? undefined : Number(kept[0]['keepMs']);
    if (tableKeepMs !== undefined) {
      this._checkWindow(tableKeepMs, rule.everyMs, rule.measurement, rule.into);
    }
    const view = quote(rule.into);
    await this._rowsOf(
      native,
      'downsampling',
      `CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} WITH (timescaledb.continuous) AS SELECT ${columns.join(', ')} FROM ${table} GROUP BY ${groups.join(', ')} WITH NO DATA`,
    );
    await this._refreshPolicy(
      native,
      view,
      tableKeepMs === undefined ? undefined : tableKeepMs - rule.everyMs,
      rule.everyMs,
      `${every} milliseconds`,
      true,
    );
    await this._rowsOf(
      native,
      'downsampling',
      'SELECT remove_retention_policy($1::regclass, if_exists => true)',
      [view],
    );
    const keepMs = rule.keepMs ?? 0;
    if (keepMs > 0) {
      await this._rowsOf(
        native,
        'downsampling',
        'SELECT add_retention_policy($1::regclass, drop_after => $2::interval)',
        [view, `${String(keepMs)} milliseconds`],
      );
    }
  }

  /**
   * Sets the refresh policy of a continuous aggregate: from `startMs` back (all of the table when
   * `undefined`) to `endMs` back, every `schedule`; `isKept` leaves a policy that exists as it is.
   */
  private async _refreshPolicy(
    native: PgPool,
    view: string,
    startMs: number | undefined,
    endMs: number,
    schedule: string,
    isKept = false,
  ): Promise<void> {
    if (!isKept) {
      await this._rowsOf(
        native,
        'retention',
        'SELECT remove_continuous_aggregate_policy($1::regclass, if_exists => true)',
        [view],
      );
    }
    await this._rowsOf(
      native,
      isKept ? 'downsampling' : 'retention',
      `SELECT add_continuous_aggregate_policy($1::regclass, start_offset => $2::interval, end_offset => $3::interval, schedule_interval => $4::interval, if_not_exists => true)`,
      [
        view,
        startMs === undefined ? null : `${String(startMs)} milliseconds`,
        `${String(endMs)} milliseconds`,
        schedule,
      ],
    );
  }

  /**
   * Refuses a retention of the table too short for the refresh window of a continuous aggregate:
   * the window ends one bucket back and covers two buckets at least, so the retention holds four.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`.
   */
  private _checkWindow(keepMs: number, everyMs: number, measurement: string, into: string): void {
    if (keepMs >= 4 * everyMs) {
      return;
    }
    throw new DeveloperError(
      'leyyo.timeseries.invalid-policy',
      `The retention of ${measurement} is shorter than four buckets of ${into}`,
      {
        connection: this.name,
        driver: this.tech,
        option: 'keepMs',
        measurement,
        into,
        hint: 'A continuous aggregate refreshes a window of at least two buckets that ends one bucket back and must stay inside the retention of the table: a refresh over dropped points drops their buckets too.',
        fix: `Keep the points of ${measurement} at least four buckets (${String(4 * everyMs)} ms), or make the buckets of ${into} smaller.`,
      },
    );
  }

  /** Whether the database has the TimescaleDB extension. */
  private async _hasTimescale(native: PgPool, op: string): Promise<boolean> {
    const rows = await this._rowsOf(
      native,
      op,
      "SELECT 1 FROM pg_extension WHERE extname = 'timescaledb'",
    );
    return rows.length > 0;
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
    const mapped = this.database?.mapError(e);
    return SQL_CLASSES.find(([sql]) => mapped instanceof (sql as typeof SqlQueryError))?.[1];
  }

  /**
   * INSERTs per measurement and set of columns, with their values: one, or several where the rows
   * need more parameters than a statement of PostgreSQL can have.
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
    const parts = [...groups.values()].flatMap((g) => {
      const size = Math.max(1, Math.floor(MAX_PARAMETERS / g.columns.length));
      return Array.from({ length: Math.ceil(g.rows.length / size) }, (_, part) => ({
        ...g,
        rows: g.rows.slice(part * size, (part + 1) * size),
      }));
    });
    return parts.map((g) => {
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
