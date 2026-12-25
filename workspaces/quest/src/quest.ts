import { connect as connectSocket } from 'node:net';
import {
  DeveloperError,
  logger,
  networkErrors,
  timeLimits,
  transportPolicy,
  type HookSet,
  type TransportTls,
} from '@leyyo/core';
import type { pg } from '@leyyo/sql-postgres/sdk';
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
  type TimeseriesDownsampling,
  type TimeseriesRetention,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import type { Sender } from '@questdb/nodejs-client';
import { TimeseriesQuestConfig, type TimeseriesQuestOptions } from './config/quest.config.ts';

/** The library's own options of `.native(...)`. */
export interface TimeseriesQuestNative {
  /**
   * More keys of the sender's configuration string (`request_timeout`, `retry_timeout`,
   * `tls_verify`, ...); the options win.
   */
  readonly sender?: Readonly<Record<string, string | number | boolean>>;
  /** More options of the pg pool; the options win. */
  readonly pg?: pg.PoolConfig;
}

/**
 * The setup of `TimeseriesQuest`: `.configure(...)`, `.native(...)` with the options of the sender
 * and the pg pool, `.attach()`.
 */
export class TimeseriesQuestSetup extends TimeseriesSetup<
  TimeseriesQuest,
  TimeseriesQuestOptions,
  TimeseriesQuestOptions,
  TimeseriesQuestNative
> {}

/** The clients of a QuestDB connection. */
export interface QuestClients {
  /** Writes points over the HTTP API (InfluxDB line protocol). */
  readonly sender: Sender;
  /** Runs queries over the PostgreSQL protocol. */
  readonly pool: pg.Pool;
}

const log = logger.named('leyyo.timeseries.TimeseriesQuest');

/** Statuses of the HTTP API, from the message of the client. */
const HTTP_STATUS = /statusCode=(\d+)/;

/** HTTP statuses of a call that ran out of its time: 408, 504, and 524 of the QuestDB sender. */
const HTTP_TIMEOUTS: ReadonlySet<number> = new Set([408, 504, 524]);

/** Messages of a connection that broke, besides the socket codes of `networkErrors`. */
const BROKEN = /socket hang up|connection terminated/i;

/**
 * pg's `query_timeout`, and pg-pool's wait for a free client (`connectionTimeoutMillis`): a call
 * that took too long, which leaves the connection up.
 */
const CALL_TIMEOUT = /Query read timeout|timeout exceeded when trying to connect/i;

/**
 * The longest wait for a new PGWire connection or a free client of the pool, within `timeoutMs`,
 * unless `.native({ pg: { connectionTimeoutMillis } })` sets another; pg waits forever without it.
 */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * The longest a PGWire query waits for its answer, within `timeoutMs` (a query the call gave up on
 * ends its connection then, so QuestDB stops it too), unless `.native({ pg: { query_timeout } })`
 * sets another; pg waits forever without it.
 */
const QUERY_TIMEOUT_MS = 60_000;

/** When TCP keepalive first asks an idle PGWire peer (10 s); the system's own default is 2 hours. */
const KEEP_ALIVE_DELAY_MS = 10_000;

/** The longest wait for the HTTP port to take a connection, within `timeoutMs`. */
const PROBE_TIMEOUT_MS = 5000;

/** `retry_timeout` of the sender when `.native({ sender })` sets none: its own default. */
const RETRY_TIMEOUT_MS = 10_000;

/** How long after `retry_timeout` a write is given up when the sender did not end it. */
const RETRY_MARGIN_MS = 500;

/**
 * The most points that wait for the batches before them unless `maxWaitingPoints` says another:
 * more means that QuestDB does not keep up or does not answer, and they are held in memory.
 */
const MAX_WAITING_POINTS = 100_000;

/** Messages of QuestDB for a wrong query. */
const QUERY_MESSAGES = [
  /does not exist/i,
  /invalid column/i,
  /unexpected token/i,
  /table does not exist/i,
  /inconvertible/i,
];

/** The table of the records (`getRecord`, `setRecord`), beside the measurements. */
const RECORDS = 'leyyo_timeseries_records';

/** An hour and a day in milliseconds: the units of a TTL. */
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** The type id of PostgreSQL's `timestamp`, which QuestDB sends for its timestamps. */
const TIMESTAMP_OID = 1114;

/** A value of the client's configuration string; `;` is doubled. */
function configValue(value: string | number | boolean): string {
  return String(value).replaceAll(';', ';;');
}

/**
 * A QuestDB database: `TimeseriesQuest.create().configure(TIMESERIES_QUEST_CONFIG).attach()` reads
 * `TIMESERIES_QUEST_*`, `.configure({ host })` takes the options. Points go through the HTTP API of `@questdb/nodejs-client` (tables and columns are created on the first
 * write; tags become symbols, a `number` a double, a `bigint` a long; the time is the designated
 * `timestamp` column). Queries are SQL over the PostgreSQL protocol, on the `pg` of
 * `@leyyo/sql-postgres`, with positional parameters (`$1`). Writes of one connection run one at a
 * time, since they share the sender's buffer.
 */
export class TimeseriesQuest extends TimeseriesBase<QuestClients, TimeseriesQuestOptions> {
  private readonly _library: TimeseriesQuestNative;
  private _writing: Promise<unknown> = Promise.resolve();
  /** How many points wait for the batches before them. */
  private _waitingPoints = 0;
  /** The writes that sent or queued their first batch, by their signal: the rest is never refused. */
  private readonly _begun = new WeakSet<AbortSignal>();
  /** Whether the last write found the HTTP port closed: the next one looks at it first. */
  private _isHttpDown = false;

  /** The setup of a QuestDB database. */
  static create(name?: string): TimeseriesQuestSetup {
    return new TimeseriesQuestSetup(
      name,
      (settings, n, library, hooks) => new TimeseriesQuest(n, settings, library, hooks),
      TimeseriesQuestConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesQuestOptions, TimeseriesQuestOptions>,
    library: TimeseriesQuestNative | undefined,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('quest', name, settings, library, hooks);
    this._library = library ?? {};
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read (at start).
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: TimeseriesQuestOptions): TimeseriesQuestOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback the
   * pg pool and the sender go with TLS and the certificate verified (the password goes with both),
   * unless it has an exception (`insecure`). The weaker of the two is reported:
   * `rejectUnauthorized: false` of `pg.ssl` or `tls_verify: 'unsafe_off'` of the sender read
   * `unverified`.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(o: TimeseriesQuestOptions): void {
    const ssl = this._sslOf(o);
    const isUnverified =
      (typeof ssl === 'object' && ssl.rejectUnauthorized === false) ||
      String(this._library.sender?.['tls_verify']) === 'unsafe_off';
    const tls: TransportTls =
      ssl === undefined || ssl === false ? 'none' : isUnverified ? 'unverified' : 'verified';
    transportPolicy.check({
      kind: 'quest',
      name: this.name,
      address: o.host,
      tls,
      // The user and the password are `admin` / `quest` when missing.
      hasCredentials: true,
      insecure: o.insecure,
      setting:
        'TIMESERIES_QUEST_SSL, the pg.ssl of .native(...) (a private CA: ssl: { ca }), or TIMESERIES_QUEST_INSECURE_REASON',
    });
  }

  /**
   * The TLS of both connections: off with `ssl: false`; with `ssl: true` the `pg.ssl` of
   * `.native(...)` (its CA), else verified TLS; when `ssl` is missing, verified TLS off loopback
   * and the `pg.ssl` of `.native(...)` (none without it) on loopback.
   */
  private _sslOf(o: TimeseriesQuestOptions): pg.PoolConfig['ssl'] {
    const own = this._library.pg?.ssl;
    if (o.ssl === false) {
      return false;
    }
    if (o.ssl === true || !transportPolicy.isLoopback(o.host)) {
      return own ?? true;
    }
    return own;
  }

  protected async open(): Promise<QuestClients> {
    const o = this.resolved();
    // pg and the QuestDB client are loaded on the first open, so an application whose connection
    // never opens never loads them.
    const [sdk, { Sender }] = await Promise.all([
      import('@leyyo/sql-postgres/sdk'),
      import('@questdb/nodejs-client'),
    ]);
    const pool = new sdk.pg.Pool({
      types: this._utcTypes(sdk.pg),
      connectionTimeoutMillis: this.withinCall(CONNECT_TIMEOUT_MS),
      query_timeout: this.withinCall(QUERY_TIMEOUT_MS),
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEP_ALIVE_DELAY_MS,
      ...this._library.pg,
      host: o.host,
      port: o.pgPort ?? 8812,
      user: o.user ?? 'admin',
      password: o.password ?? 'quest',
      database: 'qdb',
      // Verified TLS off loopback unless ssl says otherwise (common-1660).
      ...(this._sslOf(o) === undefined ? {} : { ssl: this._sslOf(o) }),
    });
    // pg-pool listens to the errors of a client only while it is idle; a client that breaks while
    // it is checked out (through `native.pool`) emits with nobody listening, and the process would
    // exit. So every client keeps a listener of its own for its whole life. It logs the first
    // error only (a broken connection may emit again); the query that runs fails by itself, and
    // pg-pool drops a client that is no longer queryable.
    pool.on('connect', (client) => {
      let hasFailed = false;
      client.on('error', (e) => {
        if (!hasFailed) {
          hasFailed = true;
          log.warn('A QuestDB connection failed', this.mapError(e, 'connection'));
        }
      });
    });
    // An idle client that breaks emits on the pool too; without a listener the process would exit.
    // Its own listener has logged it already.
    pool.on('error', () => undefined);
    try {
      await pool.query('SELECT 1');
      await this._probeHttp();
      const sender = await Sender.fromConfig(this._configOf());
      return { sender, pool };
    } catch (e) {
      await pool.end().catch(() => undefined);
      // At connect a timeout means the server cannot be reached; there is no connection to keep.
      if (this.errorClassOf(e) === TimeseriesTimeoutError) {
        throw TimeseriesUnavailableError.from(e, {
          connection: this.name,
          driver: this.tech,
          op: 'connect',
        });
      }
      throw e;
    }
  }

  protected async shut(native: QuestClients): Promise<void> {
    await this._writing.catch(() => undefined);
    const results = await Promise.allSettled([native.sender.close(), native.pool.end()]);
    const failed = results.find((r) => r.status === 'rejected');
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  /** Looks at both ways to the server: the queries' and the writes'. */
  protected async sendPing(native: QuestClients): Promise<void> {
    await Promise.all([native.pool.query('SELECT 1'), this._probeHttp()]);
  }

  /**
   * Whether the HTTP port takes connections; it sends nothing.
   * @throws {TimeseriesUnavailableError} When the port stays silent; the socket's error otherwise.
   */
  private async _probeHttp(): Promise<void> {
    const o = this.resolved();
    const socket = connectSocket({ host: o.host, port: o.httpPort ?? 9000 });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve).on('error', reject);
        socket.setTimeout(this.withinCall(PROBE_TIMEOUT_MS), () => {
          reject(
            new TimeseriesUnavailableError({
              connection: this.name,
              driver: this.tech,
              op: 'http-port',
            }),
          );
        });
      });
    } finally {
      socket.destroy();
    }
  }

  /**
   * Sends a batch after the ones before it: they share the sender's buffer.
   * @throws {TimeseriesQuotaError} when more than `maxWaitingPoints` points would wait; one batch
   * alone may always wait. Only the first batch of a write (every write has a `signal` of its own)
   * is refused, so a refused write wrote nothing and may be written again.
   */
  protected append(
    native: QuestClients,
    points: readonly TimeseriesStampedPoint[],
    signal: AbortSignal,
  ): Promise<void> {
    const maxWaitingPoints = this.resolved().maxWaitingPoints ?? MAX_WAITING_POINTS;
    if (
      !this._begun.has(signal) &&
      this._waitingPoints > 0 &&
      this._waitingPoints + points.length > maxWaitingPoints
    ) {
      return Promise.reject(
        new TimeseriesQuotaError({
          connection: this.name,
          driver: this.tech,
          op: 'write',
          reason: 'too-many-waiting',
          waitingPoints: this._waitingPoints,
          maxWaitingPoints,
        }),
      );
    }
    this._begun.add(signal);
    this._waitingPoints += points.length;
    const next = this._writing
      .catch(() => undefined)
      .then(async () => {
        this._waitingPoints -= points.length;
        // Its caller was told that it failed: sent now, its points would be written twice.
        if (!signal.aborted) {
          await this._send(native, points);
        }
      });
    this._writing = next;
    return next;
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** SQL over the PostgreSQL protocol; buckets with `timestamp_floor`, aligned to the epoch. */
  protected async fetch(
    native: QuestClients,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const field = timeseriesDriverTool.quote(range.field);
    const values: unknown[] = [];
    const where = [
      `timestamp >= '${range.from.toISOString()}'`,
      `timestamp < '${range.to.toISOString()}'`,
      `${field} IS NOT NULL`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => {
        values.push(v);
        return `${timeseriesDriverTool.quote(k)} = $${String(values.length)}`;
      }),
    ].join(' AND ');
    const aggregate = range.aggregate;
    const time =
      aggregate === undefined
        ? 'timestamp'
        : `timestamp_floor('${String(aggregate.everyMs)}T', timestamp)`;
    const value = aggregate === undefined ? field : `${aggregate.fn}(${field})`;
    const columns = [
      `${time} AS "__t"`,
      `${value} AS "__v"`,
      ...groupBy.map((g, index) => `${timeseriesDriverTool.quote(g)} AS "__g${String(index)}"`),
    ];
    const groups = ['"__t"', ...groupBy.map((_, index) => `"__g${String(index)}"`)];
    const sql = `SELECT ${columns.join(', ')} FROM ${timeseriesDriverTool.quote(range.measurement)} WHERE ${where}${
      aggregate === undefined ? '' : ` GROUP BY ${groups.join(', ')}`
    } LIMIT ${String(this.maxRows + 1)}`;
    const rows = await this._rowsOf(native.pool, 'range', sql, values);
    return rows.map((row) => ({
      time: row['__t'] as Date,
      value: Number(row['__v']),
      tags: Object.fromEntries(
        groupBy.map((g, index) => [g, timeseriesDriverTool.stringOf(row[`__g${String(index)}`])]),
      ),
    }));
  }

  protected async run<R>(
    native: QuestClients,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    if (params !== undefined && !Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.timeseries.quest.named-params',
        'QuestDB takes positional parameters ($1, $2, ...) as an array',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'QuestDB runs queries over the PostgreSQL wire protocol, which binds parameters by position ($1, $2, ...), never by name.',
          fix: "Number the parameters in the query and pass an array: query('SELECT * FROM cpu WHERE host = $1', [host]).",
        },
      );
    }
    const rows = await this._rowsOf(
      native.pool,
      'query',
      text,
      params === undefined ? undefined : [...(params as readonly unknown[])],
    );
    return { rows: rows as R[] };
  }

  /**
   * Makes the table of the records when it is missing: no TTL, so the records outlive the
   * retention of the measurements, and no WAL (`BYPASS WAL`), so a row is in the table when its
   * `INSERT` answers; a WAL table applies it later, and a read right after would miss it. Another
   * process making it too is fine.
   */
  protected override async prepareRecords(native: QuestClients): Promise<void> {
    try {
      await native.pool.query(
        `CREATE TABLE IF NOT EXISTS ${RECORDS} (key SYMBOL, value VARCHAR, ts TIMESTAMP) TIMESTAMP(ts) PARTITION BY NONE BYPASS WAL`,
      );
    } catch (e) {
      if (!(e instanceof Error) || !/already exists/i.test(e.message)) {
        throw e;
      }
    }
  }

  /** Reads the newest row of the key (`LATEST ON`): the last value written. */
  protected override async readRecord(
    native: QuestClients,
    key: string,
  ): Promise<string | undefined> {
    const result = await native.pool.query<{ value: string | null }>(
      `SELECT value FROM ${RECORDS} WHERE key = $1 LATEST ON ts PARTITION BY key`,
      [key],
    );
    return result.rows[0]?.value ?? undefined;
  }

  /**
   * Appends a row of the key, stamped with the server's time in microseconds, so the newest row is
   * the last write. Plain, with no compare: QuestDB has no unique key nor a conditional write, so
   * it is safe only for the one process that writes the record (a task of a deploy job).
   */
  protected override async writeRecord(
    native: QuestClients,
    key: string,
    value: string,
  ): Promise<void> {
    await native.pool.query(
      `INSERT INTO ${RECORDS} (key, value, ts) VALUES ($1, $2, systimestamp())`,
      [key, value],
    );
  }

  /**
   * The parsers of the pool: QuestDB's timestamps are UTC without a zone, which pg would read as
   * local times.
   */
  private _utcTypes(library: typeof pg): pg.CustomTypesConfig {
    const defaultParser = library.types.getTypeParser as (oid: number, format?: string) => unknown;
    return {
      getTypeParser: (oid: number, format?: string): unknown =>
        oid === TIMESTAMP_OID && format !== 'binary'
          ? (value: string) => new Date(`${value.replace(' ', 'T')}Z`)
          : defaultParser(oid, format),
    };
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
    // Loaded already by `open`; this import only hands over pg.
    const sdk = await import('@leyyo/sql-postgres/sdk');
    const client = await pool.connect();
    const max = this.maxRows;
    let count = 0;
    let result: Row | Row[];
    try {
      result = await new Promise<Row | Row[]>((resolve, reject) => {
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
    } catch (e) {
      // A client left in the middle of a query is not reused.
      client.release(true);
      throw e;
    }
    client.release();
    // Several statements in one text give a result each.
    return Array.isArray(result) ? result.flatMap((r) => r.rows) : result.rows;
  }

  /**
   * Sets the TTL of a measurement's table (`ALTER TABLE ... SET TTL n HOURS`; `keepMs: 0` removes
   * it). QuestDB drops whole partitions once all their points are older than the TTL, so the TTL is
   * a multiple of the table's partition (a table of `PARTITION BY DAY` takes whole days; QuestDB
   * refuses another with a `TimeseriesQueryError`).
   * @throws {DeveloperError} `leyyo.timeseries.retention-scope` without a measurement,
   * `leyyo.timeseries.invalid-policy` for a time that is not whole hours.
   */
  protected override async applyRetention(
    native: QuestClients,
    retention: TimeseriesRetention,
  ): Promise<void> {
    const measurement = retention.measurement;
    if (measurement === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.retention-scope',
        'QuestDB keeps a retention (TTL) per table: name the measurement',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The points of a measurement are a table; its TTL is a setting of the table, not of the database.',
          fix: "Name the measurement: timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs }), one step per table.",
        },
      );
    }
    const hours = this._hoursOf(retention.keepMs, measurement);
    await this._rowsOf(
      native.pool,
      'retention',
      `ALTER TABLE ${timeseriesDriverTool.quote(measurement)} SET TTL ${String(hours)} HOURS`,
    );
  }

  /**
   * Makes a materialized view `into` of buckets of `everyMs` (`SAMPLE BY`, aligned to the epoch),
   * with the `tags` as its keys, and its TTL from `keepMs`. QuestDB fills it with the points
   * already in the table and keeps it up to date as points come. The view of an existing name is
   * left as it is (a changed rule is a new `into`); only its TTL follows `keepMs`.
   * @throws {DeveloperError} `leyyo.timeseries.downsampling-tags` for `tags: 'all'`,
   * `leyyo.timeseries.invalid-policy` for a `keepMs` that is not whole hours.
   */
  protected override async applyDownsampling(
    native: QuestClients,
    rule: TimeseriesDownsampling,
  ): Promise<void> {
    const tags = rule.tags;
    if (tags === 'all') {
      throw new DeveloperError(
        'leyyo.timeseries.downsampling-tags',
        "QuestDB needs the tags of a downsampled measurement by name, not 'all'",
        {
          connection: this.name,
          driver: this.tech,
          measurement: rule.measurement,
          into: rule.into,
          hint: 'A materialized view groups by the columns it names; QuestDB cannot tell the tag columns of a table from its fields.',
          fix: "List the tags the buckets keep: tags: ['host', 'region'] (or [] for one series of the whole measurement).",
        },
      );
    }
    const keepMs = rule.keepMs ?? 0;
    const hours = this._hoursOf(keepMs, rule.measurement);
    const q = (name: string): string => timeseriesDriverTool.quote(name);
    const fn = rule.fn;
    const columns = [
      'timestamp',
      ...tags.map((t) => q(t)),
      ...rule.fields.map((f) => `${fn}(${q(f)}) AS ${q(f)}`),
    ];
    const partition = keepMs % DAY_MS === 0 ? 'DAY' : 'HOUR';
    const view = q(rule.into);
    await this._rowsOf(
      native.pool,
      'downsampling',
      `CREATE MATERIALIZED VIEW IF NOT EXISTS ${view} AS (SELECT ${columns.join(', ')} FROM ${q(rule.measurement)} SAMPLE BY ${String(rule.everyMs)}T) PARTITION BY ${partition}`,
    );
    await this._rowsOf(
      native.pool,
      'downsampling',
      `ALTER MATERIALIZED VIEW ${view} SET TTL ${String(hours)} HOURS`,
    );
  }

  /**
   * A retention in whole hours, the smallest unit of a TTL in QuestDB.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`.
   */
  private _hoursOf(keepMs: number, measurement: string): number {
    if (keepMs % HOUR_MS !== 0) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-policy',
        'QuestDB keeps a TTL in whole hours',
        {
          connection: this.name,
          driver: this.tech,
          option: 'keepMs',
          measurement,
          hint: 'The TTL of a QuestDB table drops whole partitions; its smallest unit is an hour.',
          fix: 'Give keepMs as a multiple of 3_600_000 (and of the partition of the table, e.g. 86_400_000 for PARTITION BY DAY).',
        },
      );
    }
    return keepMs / HOUR_MS;
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    const code = this._codeOf(e);
    if (code === '28P01' || code === '28000') {
      return TimeseriesAuthenticationError;
    }
    // A statement canceled by `statement_timeout`.
    if (code === '57014') {
      return TimeseriesTimeoutError;
    }
    if (code !== undefined && (code.startsWith('42') || code.startsWith('22'))) {
      return TimeseriesQueryError;
    }
    const message = e instanceof Error ? `${e.message} ${code ?? ''}` : '';
    const status = HTTP_STATUS.exec(message)?.[1];
    if (status !== undefined) {
      const value = Number(status);
      // A server that answers is reached (dsr.10.1): busy is a quota (dsr.10.2), another failure
      // of the server `TimeseriesDatabaseError`; neither takes the connection down.
      return value === 401 || value === 403
        ? TimeseriesAuthenticationError
        : HTTP_TIMEOUTS.has(value)
          ? TimeseriesTimeoutError
          : value === 429 || value === 503
            ? TimeseriesQuotaError
            : value >= 500
              ? undefined
              : TimeseriesQueryError;
    }
    if (CALL_TIMEOUT.test(message)) {
      return TimeseriesTimeoutError;
    }
    if (
      networkErrors.isNetwork(e) ||
      BROKEN.test(message) ||
      [...networkErrors.codes].some((c) => message.includes(c))
    ) {
      return TimeseriesUnavailableError;
    }
    // A call that ran out of its time (the sender's "HTTP request timeout"): the server may be
    // slow, the connection stays up. At connect `open` turns it into unavailable.
    if (/timeout|timed out/i.test(message)) {
      return TimeseriesTimeoutError;
    }
    if (/password authentication failed|invalid (user|password)/i.test(message)) {
      return TimeseriesAuthenticationError;
    }
    return QUERY_MESSAGES.some((i) => i.test(message)) ? TimeseriesQueryError : undefined;
  }

  /** Writes one batch and flushes it; the sender is cleared when it fails. */
  private async _send(native: QuestClients, points: readonly TimeseriesStampedPoint[]) {
    const { sender } = native;
    if (this._isHttpDown) {
      await this._probeHttp();
      this._isHttpDown = false;
    }
    try {
      for (const point of points) {
        sender.table(point.measurement);
        for (const [key, value] of Object.entries(point.tags ?? {})) {
          sender.symbol(key, value);
        }
        for (const [key, value] of Object.entries(point.fields)) {
          if (typeof value === 'number') {
            sender.floatColumn(key, value);
          } else if (typeof value === 'bigint') {
            sender.intColumn(key, value);
          } else if (typeof value === 'boolean') {
            sender.booleanColumn(key, value);
          } else {
            sender.stringColumn(key, value);
          }
        }
        await sender.at(point.time.getTime(), 'ms');
      }
      await this._flush(sender);
    } catch (e) {
      sender.reset();
      throw e;
    }
  }

  /**
   * Sends the buffer. The sender goes on retrying a refused connection past its `retry_timeout` (its
   * abort is seen only by the next request, which then sends nothing), so the write is given up
   * here soon after it. A write out of time is told as unavailable when the port takes no connection.
   * @throws {TimeseriesTimeoutError} When the port is open.
   */
  private async _flush(sender: Sender): Promise<void> {
    const flushing = sender.flush();
    const retryMs = Number(this._library.sender?.['retry_timeout'] ?? RETRY_TIMEOUT_MS);
    if (!(await timeLimits.outlasts(flushing, retryMs + RETRY_MARGIN_MS))) {
      try {
        await flushing;
        return;
      } catch (e) {
        if (this.errorClassOf(e) === TimeseriesTimeoutError) {
          await this._checkHttp();
        }
        throw e;
      }
    }
    flushing.catch(() => undefined);
    await this._checkHttp();
    throw new TimeseriesTimeoutError({ connection: this.name, driver: this.tech, op: 'write' });
  }

  /** `_probeHttp` after a write that got no answer; the next write remembers a closed port. */
  private async _checkHttp(): Promise<void> {
    try {
      await this._probeHttp();
    } catch (e) {
      this._isHttpDown = true;
      throw e;
    }
  }

  /** The configuration string of the sender: HTTP, no automatic flush, the credentials. */
  private _configOf(): string {
    const o = this.resolved();
    const own: Record<string, string | number | boolean> = {
      ...this._library.sender,
      addr: `${o.host}:${String(o.httpPort ?? 9000)}`,
      auto_flush: 'off',
      ...(o.user === undefined ? {} : { username: o.user }),
      ...(o.password === undefined ? {} : { password: o.password }),
    };
    const pairs = Object.entries(own).map(([k, v]) => `${k}=${configValue(v)};`);
    const ssl = this._sslOf(o);
    return `${ssl === undefined || ssl === false ? 'http' : 'https'}::${pairs.join('')}`;
  }

  /** The `code` of an error: a SQLSTATE or a socket code. */
  private _codeOf(e: unknown): string | undefined {
    if (typeof e !== 'object' || e === null || !('code' in e)) {
      return undefined;
    }
    return typeof e.code === 'string' ? e.code : undefined;
  }
}
