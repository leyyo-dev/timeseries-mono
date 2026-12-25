# leyyo/timeseries-mono design

Status: phases 1 to 3 written on 2026-11-07 (base, InfluxDB, PostgreSQL/TimescaleDB, QuestDB,
Redis, MongoDB, VictoriaMetrics, a memory database).
The open questions are in section 12, the decisions in section 11.

## 1. Goal and scope

Named connections to time series databases, set up the same way for every database and handed to
the application through DI. It follows the shape of leyyo/sql-mono and leyyo/columnar-mono and is
a thin layer, not a data access library:

- one setup chain per database,
- named connections, opened on their first call (at bootstrap when eager, see "When a connection
  opens") and closed at shutdown,
- one `write` for points, the same point for every database,
- one `query` for databases that run text queries (SQL, InfluxQL), the driver's own client
  (`native`) for everything else,
- one `range` to read a field the same way on every driver, raw or in buckets,
- one set of error classes, mapped from every driver's errors,
- a non-critical health check per connection through `healthChecks` of `@leyyo/core` (run once
  `@leyyo/app-infra` is loaded).

Out of scope, for now:

- **Environment variables.** The application reads its config and passes the values.
- **Schemas.** Through `query` or `native`. Retention and downsampling rules are steps of
  `@leyyo/timeseries-migrate` (`timeseriesPolicies`, decision 15), never connection options.

Metrics are in scope: `timeseries_operations_total{connection, op, result}` and
`timeseries_operation_duration_seconds{connection, op}` (`timeseriesMetrics`, `src/metrics.ts`,
through `metricFactory` of `@leyyo/core`), measured in the base around `connect`, `write`, `query`,
`range` and `ping`, so every driver has them. `result` is `ok` or `error`; the labels never hold a
measurement, a field or a value (`nam.10.6`).

Analytical databases (ClickHouse, DuckDB, ...) are in leyyo/columnar-mono, relational ones in
leyyo/sql-mono.

## 2. Not providers

Databases are not providers (`prv.6.1`):

| sql-mono      | timeseries-mono     | Role                                                                       |
| ------------- | ------------------- | -------------------------------------------------------------------------- |
| `SqlDatabase` | `TimeseriesBase`    | abstract base of a connection; drivers extend it                           |
| `SqlSetup`    | `TimeseriesSetup`   | the setup chain, ending with `.attach()`                                   |
| `sqls`        | `timeseries`        | the pool of attached connections, by name (`prv.6.4`)                      |
| `SqlHost`     | `TimeseriesHost`    | joins the lifecycle: opens the eager ones at bootstrap, closes at shutdown |
| `@InjectSql`  | `@InjectTimeseries` | lazy accessor over the pool                                                |

Driver classes are `Timeseries{Driver}` (`TimeseriesInflux`, `TimeseriesPostgres`), as the leyyo
`dsr` rule names them, so they never clash with the classes of the packages they build on
(`SqlPostgres` of sql-postgres).

## 3. Packages

| Folder                | Package                      | Library                                                       |
| --------------------- | ---------------------------- | ------------------------------------------------------------- |
| `workspaces/base`     | `@leyyo/timeseries`          | none                                                          |
| `workspaces/influx`   | `@leyyo/timeseries-influx`   | `@influxdata/influxdb3-client`                                |
| `workspaces/postgres` | `@leyyo/timeseries-postgres` | a database of `@leyyo/sql-postgres` (`pg`)                    |
| `workspaces/quest`    | `@leyyo/timeseries-quest`    | `@questdb/nodejs-client`, `pg` from `@leyyo/sql-postgres/sdk` |
| `workspaces/redis`    | `@leyyo/timeseries-redis`    | node-redis from `@leyyo/cache-redis`                          |
| `workspaces/mongo`    | `@leyyo/timeseries-mongo`    | a store of `@leyyo/document-mongodb` (`mongodb`)              |
| `workspaces/victoria` | `@leyyo/timeseries-victoria` | none: the HTTP API through `@leyyo/http`                      |

- All `x-be-component`, `x-mr-child`; no `timeseries-types` and no `timeseries-contracts`.
- `@leyyo/core` and `@leyyo/timeseries` are peer dependencies of every driver.
- A driver is the only package that installs its library, and re-exports it from its `/sdk` entry
  (`prv.3.2`; `influxdb` from `@leyyo/timeseries-influx/sdk`, `questdb` from
  `@leyyo/timeseries-quest/sdk`), never from its main entry, so the application never adds the
  library to its own package.json and importing the driver loads no library; a driver on a system another Leyyo package already connects to builds on that package (section 11.4).

## 4. Setup

```ts
TimeseriesInflux.create().configure(TIMESERIES_INFLUX_CONFIG).attach(); // TIMESERIES_INFLUX_*
const metrics = TimeseriesInflux.create('metrics')
  .configure({ host, token, database: 'metrics', maxBatchPoints: 10_000 })
  .native({ timeout: 10_000 }) // the client's other options
  .attach();
const ts = TimeseriesPostgres.create('ts').configure(TIMESERIES_POSTGRES_CONFIG).attach();
```

- The leyyo `dsr` rule: `create(name?)` (kebab-case, `main` without one), one `.configure(...)`
  (the options, or the config's token, class or an arrow returning it, read and checked at
  bootstrap, whether the connection opens then or not), an optional `.native(...)` and
  `.attach()`. Another name reads `TIMESERIES_{DRIVER}_{NAME}_*`.
- `maxBatchPoints` is an option of every driver: the most points one call sends (5000).
- `maxRows` is an option of every driver (2026-11-15): the most rows one `range` or `query` reads
  (100000). One more stops the read with `TimeseriesTooManyRowsError` (a `TimeseriesQueryError`
  with `maxRows` in its params), never a silent cut: drivers stop while reading (`collect` over a
  stream or cursor, `LIMIT` / `COUNT` of `maxRows + 1`, pg rows counted as they arrive; Redis
  shares `maxRows + 1` among the series it counts first, so the total is bounded, not each
  series, 2026-11-16; more series than `maxRows` are read with `TS.RANGE` in rounds of 500;
  VictoriaMetrics' JSON answer is read up to `1 MiB + 64 bytes × maxRows`, 2026-11-16) and the
  base checks every result. Aggregate, page by time or with `LIMIT`/`OFFSET`, or raise it.
- `timeoutMs` is an option of every driver (2026-11-15, `dsr.10.3`): the base limits every call
  (`TimeseriesTimeoutError`, the connection stays up) and the open (`TimeseriesUnavailableError`,
  a client that opens late is closed) to it; 5 minutes by default (Redis 30 seconds, 2026-12-25), a ceiling that only stops a call
  that never ends, `0` for none. A driver's own limits (QuestDB's query timeout, PostgreSQL's
  statement timeout) stay below it.
- `connect()` keeps the open in flight (2026-11-16, the columnar pattern): a second call shares it,
  and `close()` waits for it and closes its client, so a shutdown during a probe leaves no client
  open. `TimeseriesHost` logs a connection that fails to close as a warning with its name.
- The Redis driver never keeps the node-redis client of its `CacheRedis`: `@leyyo/cache-redis`
  replaces the client of a connection whose command ran out of time, so every call reads the
  current one from the connection (`clientOf`).
- PostgreSQL, MongoDB and Redis build on `@leyyo/sql-postgres`, `@leyyo/document-mongodb` and
  `@leyyo/cache-redis` (`dsr.5`): their configs extend the root's under their own prefix and fall
  back to its keys (secrets excepted); an attached root connection with the same parameters is
  shared (`TimeseriesBase.shareOf`) when the connection opens, otherwise the driver opens and
  closes one of its own. `eager` is not a parameter of the sharing (2026-11-27): it says when a
  connection opens, not where, so an eager root is shared too. QuestDB only speaks the PostgreSQL protocol and has a config of its own (`dsr.5.7`).

## 5. The point

```ts
interface TimeseriesPoint {
  measurement: string; // table, collection, first part of a key
  tags?: Record<string, string>; // labels that tell series apart, indexed
  fields: Record<string, number | bigint | string | boolean>; // at least one
  time?: Date; // the time of the write when missing
}
```

| Database          | measurement            | tags                 | fields                                  | time                   |
| ----------------- | ---------------------- | -------------------- | --------------------------------------- | ---------------------- |
| InfluxDB          | measurement / table    | tags                 | float, integer (`bigint`), string, bool | timestamp              |
| PostgreSQL / Tsdb | table (`schema.table`) | columns              | columns                                 | `time` column          |
| QuestDB           | table (auto-created)   | symbols              | double, long (`bigint`), string, bool   | designated `timestamp` |
| RedisTimeSeries   | first part of the key  | labels and key parts | one series per field, numbers only      | sample timestamp (ms)  |
| MongoDB           | time series collection | `tags` (`metaField`) | top-level fields                        | `time` (`timeField`)   |
| VictoriaMetrics   | metric name prefix     | labels               | metric `{measurement}_{field}`, numbers | sample timestamp (ms)  |

## 6. DI and the pool

```ts
timeseries.get('metrics');
timeseries.get(TimeseriesInflux, 'metrics'); // typed `native`

@Injectable()
class MetricService {
  @InjectTimeseries('metrics')
  accessor metrics!: TimeseriesBase;
}
```

`TimeseriesHost` reads the config of every connection at bootstrap, opens the eager ones then (a
required one that fails stops the start), leaves the others for their first call (see "When a
connection opens") and closes them at shutdown. Every connection gets a non-critical health check
`timeseries-<name>` that calls `ping()`, through `healthChecks` of `@leyyo/core`; it runs once
`@leyyo/app-infra` is loaded. A connection that has not opened yet is `UP` (`connection: idle`)
without a ping, and the check never opens it.

## 7. The connection

```ts
abstract class TimeseriesBase<N = unknown> {
  readonly name: string;
  readonly tech: string; // 'influx', 'postgres', 'quest', 'redis'
  readonly native: N;
  readonly hasQuery: boolean; // false for Redis (and MongoDB)
  write(points: readonly TimeseriesPoint[]): Promise<void>;
  query<R>(text: string, params?: TimeseriesParams): Promise<{ rows: R[] }>;
  ping(): Promise<void>;
  mapError(e: unknown, op?: string): BaseError;
}
```

- `write` checks every point (a measurement and a field, `leyyo.timeseries.invalid-point`), sets
  a missing time, and sends batches of `maxBatchPoints`; a later batch that fails leaves the
  earlier ones written.
- **Query parameters are written as the database writes them**: `$name` (an object) for InfluxDB,
  `$1` (an array) for PostgreSQL and QuestDB, the API's query arguments (`time`, or `start`,
  `end`, `step`) for VictoriaMetrics' PromQL. No rewriting.
- Rows come back as the library gives them.
- `native`: InfluxDB 3's `InfluxDBClient`, pg's `Pool` (the sql-postgres database's own;
  closing this connection leaves it open), `{ sender, pool }` for QuestDB, node-redis's client,
  the `Db` of the MongoDB store (the store's own; it stays open too), the `HttpClient` of
  VictoriaMetrics.
- MongoDB creates a missing collection as a plain one, so
  `TimeseriesMongo.createMeasurement(m, { granularity, expireAfterSeconds })` creates the time
  series collection first.

## 7a. Range

```ts
const series = await db.range({
  measurement: 'cpu',
  field: 'usage',
  from, // included
  to, // excluded
  where: { region: 'eu' }, // tag equality
  groupBy: ['host'], // one series per host
  aggregate: { fn: 'avg', everyMs: 60_000 }, // avg, min, max, sum, count, first, last
});
// [{ tags: { host: 'a' }, points: [{ time, value }, ...] }, ...]
```

- The same answer on every driver: series ordered by their `groupBy` values (`''` for a missing
  tag), points by time. Without `groupBy` one series with empty tags; a range without points
  gives no series.
- Without `aggregate` the raw points; with it one point per bucket that has points, at the start
  of the bucket. Buckets are aligned to the epoch (`time - time % everyMs`).
- Only numbers are read; a `boolean` is `1` or `0` where the database keeps it (MongoDB, memory).
- A wrong range (no field, `from` not before `to`, a `where` or `groupBy` tag name that is not a
  label name `[A-Za-z_][A-Za-z0-9_]*`, an empty `where` value, `everyMs` not a positive integer, an
  unknown function) is `leyyo.timeseries.invalid-range`, before anything is sent. Tag names go into
  the filters of the database (PromQL matchers, `TS.MRANGE` filters), so the base allows nothing
  else; a driver whose filter cannot hold a value refuses it too (Redis).
- Where it runs:

  | Driver          | How                                                                             |
  | --------------- | ------------------------------------------------------------------------------- |
  | InfluxDB        | SQL: `date_bin`, `first_value` / `last_value` (InfluxDB 3)                      |
  | PostgreSQL      | SQL: buckets of epoch milliseconds (no TimescaleDB needed), `array_agg`         |
  | QuestDB         | SQL: `timestamp_floor('{everyMs}T', timestamp)`, `first` / `last`               |
  | MongoDB         | an aggregation pipeline: `$group` on epoch milliseconds                         |
  | Redis           | `TS.MRANGE` on the field's series; the base aggregates the raw samples          |
  | VictoriaMetrics | MetricsQL rollups by bucket (`query_range`, `offset 1ms`); `first` / `last` raw |
  | memory          | `select`; the base aggregates                                                   |

- A driver gives rows from `fetch`: buckets when it sets `hasNativeAggregation`, raw points
  otherwise; the base checks the range, aggregates raw points and builds the series.

## 8. Errors

| Class                           | Extends                   | When                                                                             |
| ------------------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| `TimeseriesUnavailableError`    | `ServiceUnavailableError` | the server cannot be reached or the connection broke (a timeout at connect too)  |
| `TimeseriesTimeoutError`        | `GatewayTimeoutError`     | a call ran out of its time (`timeoutMs`, a statement timeout, a 408, 504 or 524) |
| `TimeseriesAuthenticationError` | `BaseError`               | the credentials were refused or have no right                                    |
| `TimeseriesQuotaError`          | `TooManyRequestsError`    | a rate limit, a quota or a busy server (a 429 or 503, `RESOURCE_EXHAUSTED`)      |
| `TimeseriesQueryError`          | `BaseError`               | a wrong query or wrong points: syntax, unknown table, wrong type                 |
| `TimeseriesDatabaseError`       | `BaseError`               | anything else, e.g. a 500 or 502 of a server that answered                       |

Only `TimeseriesUnavailableError` marks an optional connection down (`dsr.10.1`): a server that
answers, busy or failing, is reached, so its errors (a 503 among them, `dsr.10.2`) leave the
connection up.

Params: `connection` (the connection name), `driver` (its `tech`) and `op` (`write`, `query`, `ping`, `connect`, `close`). The PostgreSQL driver
maps through the mapping of `@leyyo/sql-postgres` (SQLSTATEs) and turns its classes into these.
`mapError` gives the classes of this package back as they are, maps what the driver knows (the
errors of `@leyyo/http` among them, by their status) and leaves any other error of the platform
(a `DeveloperError`) as it is.

## 9. Tests

`@leyyo/timeseries-testing` ships `timeseriesSuite`: write and read back, no points, a missing
time, batches, a wrong query, a closed connection. Each driver runs it against a real server when
its URL is set (`CONTRIBUTING.md`) and has unit tests of its error mapping.

It also ships `TimeseriesMemory`, a database in memory for tests of code that writes points, and
the suite runs against it always, with no server:

```ts
const metrics = TimeseriesMemory.create('metrics').configure({}).attach(); // { store } to share points
await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
metrics.native.select({ measurement: 'cpu', tags: { host: 'a' }, from, to }); // [from, to)
```

Points stay across `close` and `connect`; a point of the same series and time merges its fields
(the later wins, as in InfluxDB); `ping` always answers. It opens at bootstrap unless its `eager`
says otherwise (see "When a connection opens"). It has no text queries (`hasQuery` is
`false`); reads are structured (`range`, `select`), never a parsed subset of SQL.

## 10. Phases

1. Base, InfluxDB, PostgreSQL/TimescaleDB, QuestDB, Redis (2026-11-07).
2. MongoDB on `@leyyo/document-mongodb`, and the memory database (2026-11-07).
3. VictoriaMetrics (2026-11-07).
4. The common read API, `range` (2026-11-07).
5. TDengine and Apache IoTDB, much later (`todo.md`).

## 11. Decisions

Taken on 2026-11-07 while writing phase 1 (to be confirmed by the developer):

1. **Own base.** `@leyyo/timeseries`, not drivers on top of `@leyyo/sql` or `@leyyo/columnar`:
   InfluxDB and Redis are not SQL, and points are the common ground.
2. **Point model.** The line protocol's measurement, tags, fields and time.
3. **InfluxDB 3 client.** It writes to v2 and v3 servers; queries (SQL, InfluxQL) need InfluxDB 3.
   The client needs a token even for a server without auth.
4. **Builds on other Leyyo packages** (as pubsub-mono does): PostgreSQL on a database of
   `@leyyo/sql-postgres`; QuestDB queries with its `pg`, taken from `@leyyo/sql-postgres/sdk` when
   the connection opens (the PostgreSQL driver takes `pg.Query` for its streams from there too,
   once its database is open); Redis with the node-redis of
   `@leyyo/cache-redis`, but on its own client and server: time series must survive a restart,
   and the cache's Redis keeps nothing (`cas.1.3`). MongoDB on the MongoDB driver of
   leyyo/document-mono (the developer's decision).
5. **QuestDB timestamps** are read as UTC (pg reads `timestamp` as local time otherwise).
6. **Redis stores numbers only**: a `boolean` is `1`/`0`, a string field is refused
   (`leyyo.timeseries.redis.not-a-number`).
7. **Memory database** (the developer's decision, 2026-11-07): `TimeseriesMemory` in
   `@leyyo/timeseries/testing`, with structured reads (`native.select`) instead of a SQL subset.
8. **No area or provider** in common-mono (confirmed by common-mono, 2026-11-07); the org rule is
   `mon.11.23`. Every attached database has the stereotype `timeseries`, its driver the sub-kind.
9. **No Amazon Timestream driver**: Timestream for LiveAnalytics is closed to new customers since
   2025-06-20; Timestream for InfluxDB, which AWS points them to, is reached with
   `timeseries-influx`.
10. **VictoriaMetrics here**, not in `@leyyo/app-infra`: it is a database the application writes
    to and queries; shipping the application's own metrics is the infra phase of app-infra.
11. **TDengine and Apache IoTDB** belong here, not in mqtt-mono, in a much later phase.
12. **Common read API** (the developer's decision, 2026-11-07): `range` on every driver
    (section 7a); aggregated in the database where it speaks SQL or pipelines, in the base for
    Redis, VictoriaMetrics and memory.
13. **Hooks** (2026-11-08, `docs/hooks.md` of leyyo/common-mono). `timeseries.hook(hookOrTransport,
options?)` attaches a `TimeseriesHook` (`= SourceHook`) or a transport; the base tells them `opened`
    after a connection opened and `closed` after it closed (channels `timeseries.opened`,
    `timeseries.closed`), with the secrets of the driver's config as digests. A driver that shares
    a root connection (postgres, mongo, redis; `dsr.5.5`) names it in `sharedWith`.
14. **Records and migrations** (2026-11-20). `getRecord` / `setRecordIf` write a small keyed text
    atomically on PostgreSQL, MongoDB, Redis and the memory database (`hasRecords`); InfluxDB 3 and
    QuestDB keep plain records only (`setRecord`, `hasPlainRecords`) in a store with no
    retention. `@leyyo/timeseries-migrate` keeps its history in them (and its lease, until the
    lock moved to `@leyyo/lock` on 2026-12-02); on InfluxDB and
    QuestDB its migrations run only from a task of a deploy job. VictoriaMetrics keeps only
    numbers, for its retention: its migrations are refused (the user's choice; its retention is a
    server flag).
15. **Retention and downsampling** (the user, 2026-12-16, timeseries-4, option B). They are steps
    of `@leyyo/timeseries-migrate` (`timeseriesPolicies.retain` / `.downsample`), versioned and
    reviewed, not setup options of the connection. The base checks the policy
    (`leyyo.timeseries.invalid-policy`, `src/policy.ts`) and hands it to the driver's
    `applyRetention` / `applyDownsampling` (reached through `$leyyo.retain` / `$leyyo.downsample`,
    measured as the ops `retention` and `downsampling`); a driver without one refuses with
    `leyyo.timeseries.no-retention` / `.no-downsampling` and the `hint` / `fix` of its
    `policyRefusal`. Redis keeps the policies in a hash beside its records and applies them to new
    series as they are written; TimescaleDB uses retention policies and continuous aggregates;
    QuestDB TTLs and materialized views; InfluxDB 3 the database's retention period; MongoDB
    `expireAfterSeconds`; VictoriaMetrics refuses both (server flags). The README of the package
    holds the details per driver.

## 12. Open questions

None.

## When a connection opens (2026-11-27, broker-308)

- `TimeseriesHost` reads and checks the config of every attached connection at bootstrap, so a
  missing or wrong key stops the start whether the connection opens then or not. It registers each
  with `connections` of `@leyyo/core` (`ConnectionSpec`: `open`, `probe`, `unavailable`,
  `direction`, `isEager`) and starts them: an eager connection opens at bootstrap, any other is
  idle until its first `write`, `query`, `range`, `ping`, `getRecord`, `setRecordIf` or
  `setRecord` (and `createMeasurement` of MongoDB), which opens it through
  `connection.ensureOpen()` (`openOnFirstUse` of the base; concurrent first calls share one
  open). The health check of an idle connection is `UP` without a ping, and the ping never opens
  it.
- A time series database is `outbound` (`static direction` of `TimeseriesBase`): it only takes the
  application's calls, so nothing inbound needs it open at start.
- Which connection is eager: `TIMESERIES_EAGER` (`TimeseriesConfig`, `TIMESERIES_CONFIG`, for
  every connection) wins; else the connection's own `eager` (option, or
  `TIMESERIES_{DRIVER}_EAGER`, `TIMESERIES_{DRIVER}_{NAME}_EAGER` for a named one); else the
  driver's `static defaultEager` (`false` on `TimeseriesBase`). `$leyyo.isEager()` gives the
  result once the config is loaded.
- The forks read the `_EAGER` key of their root through the fallback of their config when their
  own is not set: `SQL_POSTGRES_EAGER` for PostgreSQL, `DOCUMENT_MONGODB_EAGER` for MongoDB,
  `CACHE_REDIS_EAGER` for Redis.
- `TimeseriesMemory` sets `defaultEager` to `true`: it reads no server and no secret, so its
  `native` reads right after the start; `eager: false` leaves it for its first call.
- A driver loads its library in `open()` with `await import(...)` (types with `import type`) and
  re-exports it only from `@leyyo/timeseries-{driver}/sdk`; the main entry no longer exports
  `influxdb` or `questdb` (breaking). A process whose connection never opens never loads the
  library. InfluxDB maps the errors of its client only once the client is loaded (before, no
  error is one of its classes); QuestDB loads its client and `pg` together. PostgreSQL, MongoDB
  and Redis open a connection of their root package when they open. VictoriaMetrics has no library
  of its own.
- A first open that fails fails that call: a required connection tries again on its next call, an
  optional one is marked down and reopened in the background, as at bootstrap. After shutdown
  nothing opens a connection again.
- `native` before the open throws `leyyo.timeseries.not-open`, whose fix names `connect()`, a call
  first, or `eager: true`.
- The migrations and seeds of `@leyyo/timeseries-migrate` that run at start open only the
  connections they have steps for.
- The contract suite and the tests that need a connection open at bootstrap configure
  `eager: true`.

## Points of VictoriaMetrics are readable some seconds after the write (2026-12-23, timeseries-216)

- The first run of the contract suite on a real VictoriaMetrics (v1.155.0, `ly-victoria-metrics`)
  failed timeseries-t26, t27, t28 and t186 with empty ranges, about every second run. The driver
  was right; the suite asked too early. VictoriaMetrics documents that fresh samples are in memory
  buffers "which aren't available for querying for up to a few seconds"; measured, a new series
  showed 3 to 11 seconds after the write, and the selector the suite polled before that kept its
  empty answer for about 10 seconds more, past the suite's wait of 10 seconds (t25, another
  selector of the same series, passed in the same run).
- Decision (the agent's own): the driver stays as it is and does not flush. `/internal/force_flush`
  is documented for tests and debugging and advised against in production, so neither `write` nor
  `range` calls it and there is no "consistent read" option; the README states the contract. No
  server flag is needed in the catalog entry: no flag makes fresh points searchable at once.
- The suite got `settle` in `TimeseriesSuiteTarget` (optional), called after the points of the
  range tests are written; the VictoriaMetrics test passes the flush there, in its `read` and in
  timeseries-t211 (which waited about 11 seconds for the same reason and now takes none).
- Siblings: InfluxDB 3, QuestDB (WAL applied a moment later), TimescaleDB, MongoDB and Redis
  passed the same run by the suite's polling; none of them keeps an empty answer, so none needs
  `settle`.

## A connection attached after `TimeseriesHost.connect` ran (2026-12-23, record-39)

- A connection attached after `TimeseriesHost.connect` ran (decided by proposal 2026-12-23, by the
  session that works the todo, not by the user yet; record-39 of leyyo/common-mono; the same design
  as `CacheHost` of cache-mono and `SearchHost` of search-mono): the host opens what is attached
  late, instead of the application declaring `before: [TimeseriesHost]` on its hook (which works,
  and stays allowed). Before, such a connection was never registered with `connections`, had no
  health check, was never opened when eager, and its first call failed as unavailable. The pool
  tells the host of every attach through the pool's own watch, `timeseries.$leyyo.watch`
  (`createAttachWatch` of `@leyyo/core` 2.0.269, the floor of `@leyyo/timeseries` since; the host
  watches from the moment it took its list until its shutdown hook). The host registers it with
  `connections` in the attach itself, so its first call opens it (one shared open) whichever hook
  uses it first, and gives it its health check, `timeseries-<name>`; reading its config and
  `connections.start` (the open of an eager one) run in the background.
  `TimeseriesHost.connectLate`, a hook of `ready` and of `verify` (after every ready hook), waits
  for them and throws the first failure, so a wrong config or an eager required one that cannot open
  fails the start with its own error, never silently. After `verify` nothing waits: the failure is
  logged as an error (`a time series database attached after the start failed`) and the call fails
  with it; the next one tries again. The shutdown hook closes everything attached, late ones
  included, and ends the watch: one attached after it is not opened. Not covered: a host that is
  itself first loaded inside a hook (a plain `import()` with no static import of `@leyyo/timeseries`
  anywhere) has no bootstrap hook in that start, so nothing watches. Known limit, kept on purpose
  (record-39): a connection attached while the application runs gets no decorated classes; what the
  start binds to the connections it finds is not bound again. Tests: timeseries-t223 …
  timeseries-t225 (`workspaces/base/test/late-attach.test.ts`, on the fake driver).
- A connection attached after a pass of the migrate hosts ran is warned of (decided by proposal
  2026-12-23, by the session that works the todo, not by the user yet; record-39, its first
  sub-item; the key shape of `leyyo.sql.migrate.late.source` of sql-mono).
  `TimeseriesMigrateHost.migrate` and `TimeseriesSeedHost.seed` are one bootstrap pass each, with no
  late pass: a connection attached after `migrate` ran gets no migrations in that start, one
  attached after `seed` ran no seeds either. That is still so; what changed is that it is no longer
  silent: `TimeseriesMigrateHost.migrate` (not in a task) observes the pool's watch (`observe` of
  `AttachWatch`, `@leyyo/core` 2.0.270, the floor of `@leyyo/timeseries-migrate` since: told after
  `TimeseriesHost` took the connection, cannot refuse or break the attach), and an attach after a
  pass logs the developer warning `leyyo.timeseries.migrate.late.source` (`skipped`, `hint`, `fix`),
  once per name: `skipped` names `migrations` when `TIMESERIES_MIGRATE_ON_START` is on and the
  migrate pass ran, `seeds` when `TIMESERIES_SEED_ON_START` is on and the seed pass ran. So one
  attached in a bootstrap hook between the two passes is warned of its migrations only: it still
  gets its seeds, unmigrated. Not a warning when nothing is skipped: the check of the history alone
  (`TIMESERIES_MIGRATE_SHOULD_CHECK`, on by default) would make every application that attaches at
  runtime warn, for a step that only warns itself. The warning opens nothing and counts no pending
  steps (that needs the history, so an open connection); the fix it names is
  `timeseriesMigrate.migrate(['--<tech>', name])` (and `seed`) after the attach, or attaching before
  the host (`@OnBootstrap({ before: [TimeseriesHost] })`). Unlike sql, document and search there is
  no late pass that runs the steps of one attached inside a later hook; that stays open in
  record-39. `TimeseriesHost`'s `unwatch()` at shutdown ends the observer. No test id was reserved
  for it: it is asserted inside an existing test of `workspaces/migrate/test/migrate.test.ts`.
  Changed the next day (below): only one attached while the application runs is still warned of.
- A connection attached after `TimeseriesMigrateHost.migrate` ran gets its steps in the same start
  (decided by proposal (2026-12-24); record-39 of leyyo/common-mono). Before, one attached in a
  later bootstrap hook still got its seeds, on a schema that was never migrated. `createStartRuns`
  of `@leyyo/migrate` remembers which connections had their steps, and the hosts only call it:
  `TimeseriesMigrateHost.migrate` runs the first pass, `TimeseriesSeedHost.seed` (end of bootstrap)
  first migrates (or checks) what was attached since, whether the seeds are on or not, and
  `TimeseriesMigrateHost.finish` (`@OnVerify`) does both for what a ready hook attached, before the
  application counts as running. The lock, the history, `TIMESERIES_MIGRATE_SHOULD_CHECK` and a
  failing step (it stops the start) are those of an early connection, since every pass goes through
  `migrateRunner`. Without a late connection a later pass reads the list and nothing else. In a task
  all three do nothing: the task runs after the bootstrap stage, over everything attached by then.
  While the application runs nothing runs by itself, since no start is left to fail; the warning
  `leyyo.timeseries.migrate.late.source` stays for it. The logic is in `@leyyo/migrate` and not
  here, one copy for the areas (timeseries-t228, timeseries-t229).
- An optional connection that is down at start stops nothing (2026-12-24; `createStartRuns` of
  `@leyyo/migrate` 2.0.32, the floor of the migrate package). Before, its failed run stopped a start
  with `TIMESERIES_MIGRATE_ON_START`, although `.optional()` promises the opposite. The others get
  their steps; its own run on its return (`Connection.onRestore`), migrations before seeds. The
  optional state is read from `connections` under the area name `timeseries`, the one
  `TimeseriesHost` registers with (timeseries-t230, timeseries-t231).
