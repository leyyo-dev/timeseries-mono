# leyyo/timeseries-mono design

Status: phases 1 to 3 written on 2026-11-07 (base, InfluxDB, PostgreSQL/TimescaleDB, QuestDB,
Redis, MongoDB, VictoriaMetrics, a memory database).
The open questions are in section 12, the decisions in section 11.

## 1. Goal and scope

Named connections to time series databases, set up the same way for every database and handed to
the application through DI. It follows the shape of leyyo/sql-mono and leyyo/columnar-mono and is
a thin layer, not a data access library:

- one setup chain per database,
- named connections, opened at bootstrap and closed at shutdown,
- one `write` for points, the same point for every database,
- one `query` for databases that run text queries (SQL, InfluxQL), the driver's own client
  (`native`) for everything else,
- one set of error classes, mapped from every driver's errors,
- a non-critical health check per connection when `@leyyo/app-infra` is loaded.

Out of scope, for now:

- **Environment variables.** The application reads its config and passes the values.
- **A common read API** (a range with downsampling, `todo.md`); reads go through `query` or
  `native`.
- **Schemas, retention policies, downsampling rules, continuous aggregates.** Through `query` or
  `native`.
- **Metrics of the platform itself** (OpenTelemetry, Prometheus): the infra phase of common-mono.

Analytical databases (ClickHouse, DuckDB, ...) are in leyyo/columnar-mono, relational ones in
leyyo/sql-mono.

## 2. Not providers

Databases are not providers (`prv.6.1`):

| sql-mono      | timeseries-mono      | Role                                                        |
| ------------- | -------------------- | ----------------------------------------------------------- |
| `SqlDatabase` | `TimeseriesDatabase` | abstract base of a connection; drivers extend it            |
| `SqlSetup`    | `TimeseriesSetup`    | the setup chain, ending with `.attach()`                    |
| `sqls`        | `timeseries`         | the pool of attached connections, by name (`prv.6.4`)       |
| `SqlHost`     | `TimeseriesHost`     | joins the lifecycle: opens at bootstrap, closes at shutdown |
| `@InjectSql`  | `@InjectTimeseries`  | lazy accessor over the pool                                 |

Driver classes are `<Tech>Timeseries` (`InfluxTimeseries`, `PostgresTimeseries`), so they never
clash with the classes of the packages they build on (`PostgresDatabase` of sql-postgres).

## 3. Packages

| Folder                | Package                      | Library                                                   |
| --------------------- | ---------------------------- | --------------------------------------------------------- |
| `workspaces/base`     | `@leyyo/timeseries`          | none                                                      |
| `workspaces/influx`   | `@leyyo/timeseries-influx`   | `@influxdata/influxdb3-client`                            |
| `workspaces/postgres` | `@leyyo/timeseries-postgres` | a database of `@leyyo/sql-postgres` (`pg`)                |
| `workspaces/quest`    | `@leyyo/timeseries-quest`    | `@questdb/nodejs-client`, `pg` from `@leyyo/sql-postgres` |
| `workspaces/redis`    | `@leyyo/timeseries-redis`    | node-redis from `@leyyo/cache-redis`                      |
| `workspaces/mongo`    | `@leyyo/timeseries-mongo`    | a store of `@leyyo/document-mongodb` (`mongodb`)          |
| `workspaces/victoria` | `@leyyo/timeseries-victoria` | none: the HTTP API through `@leyyo/http`                  |

- All `x-be-component`, `x-mr-child`; no `timeseries-types` and no `timeseries-contracts`.
- `@leyyo/core` and `@leyyo/timeseries` are peer dependencies of every driver.
- A driver is the only package that installs its library and re-exports it (`prv.3.2`); a driver
  on a system another Leyyo package already connects to builds on that package (section 11.4).

## 4. Setup

```ts
const metrics = InfluxTimeseries.create('metrics')
  .influx({ host, token, database: 'metrics' }) // the InfluxDB 3 client's own options
  .timeseries({ maxBatchPoints: 10_000 })
  .attach();

const ts = PostgresTimeseries.create('ts').database('main').attach(); // a database of sqls
const quest = QuestTimeseries.create('ticks').questdb({ host, user, password }).attach();
const live = RedisTimeseries.create('live').redis({ url }).attach();
```

- `create(name?)`: kebab-case, unique among all time series connections; `default` without one.
- The driver method (`.influx(...)`, `.questdb(...)`, `.redis(...)`) is required. PostgreSQL has
  only optional ones: `.database(ref)` (the name in `sqls`, a DI token or the database itself,
  `prv.6.3`; `default` when left out) and `.postgres({ timeColumn })`.
- `.timeseries({ maxBatchPoints })` is optional: the most points one call sends (5000).
- The rules of the provider chain apply where they fit (`prv.7`), as in sql-mono.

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
timeseries.get(InfluxTimeseries, 'metrics'); // typed `native`

@Injectable()
class MetricService {
  @InjectTimeseries('metrics') accessor metrics!: TimeseriesDatabase;
}
```

`TimeseriesHost` opens every connection at bootstrap (one that fails stops the start) and closes
them at shutdown. With `@leyyo/app-infra` loaded, every connection gets a non-critical health
check `timeseries-<name>` that calls `ping()`.

## 7. The connection

```ts
abstract class TimeseriesDatabase<N = unknown> {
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
  `MongoTimeseries.createMeasurement(m, { granularity, expireAfterSeconds })` creates the time
  series collection first.

## 8. Errors

| Class                           | Extends                   | When                                                               |
| ------------------------------- | ------------------------- | ------------------------------------------------------------------ |
| `TimeseriesUnavailableError`    | `ServiceUnavailableError` | the server cannot be reached, the connection broke, a timeout      |
| `TimeseriesAuthenticationError` | `ServiceUnavailableError` | the credentials were refused or have no right                      |
| `TimeseriesQuotaError`          | `TooManyRequestsError`    | a rate limit or quota (InfluxDB Cloud's 429, `RESOURCE_EXHAUSTED`) |
| `TimeseriesQueryError`          | `BaseError`               | a wrong query or wrong points: syntax, unknown table, wrong type   |
| `TimeseriesDatabaseError`       | `BaseError`               | anything else                                                      |

Params: `database` and `op` (`write`, `query`, `ping`, `connect`, `close`). The PostgreSQL driver
maps through the mapping of `@leyyo/sql-postgres` (SQLSTATEs) and turns its classes into these.
`mapError` gives the classes of this package back as they are, maps what the driver knows (the
errors of `@leyyo/http` among them, by their status) and leaves any other error of the platform
(a `DeveloperError`) as it is.

## 9. Tests

`@leyyo/timeseries/testing` ships `timeseriesSuite`: write and read back, no points, a missing
time, batches, a wrong query, a closed connection. Each driver runs it against a real server when
its URL is set (`CONTRIBUTING.md`) and has unit tests of its error mapping.

It also ships `MemoryTimeseries`, a database in memory for tests of code that writes points, and
the suite runs against it always, with no server:

```ts
const metrics = MemoryTimeseries.create('metrics').attach(); // .memory({ store }) to share points
await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
metrics.native.select({ measurement: 'cpu', tags: { host: 'a' }, from, to }); // [from, to)
```

Points stay across `close` and `connect`; a point of the same series and time merges its fields
(the later wins, as in InfluxDB); `ping` always answers. It has no text queries (`hasQuery` is
`false`); reads are structured (`select`), never a parsed subset of SQL.

## 10. Phases

1. Base, InfluxDB, PostgreSQL/TimescaleDB, QuestDB, Redis (2026-11-07).
2. MongoDB on `@leyyo/document-mongodb`, and the memory database (2026-11-07).
3. VictoriaMetrics (2026-11-07).
4. The common read API, if agreed; TDengine and Apache IoTDB much later (`todo.md`).

## 11. Decisions

Taken on 2026-11-07 while writing phase 1 (to be confirmed by the developer):

1. **Own base.** `@leyyo/timeseries`, not drivers on top of `@leyyo/sql` or `@leyyo/columnar`:
   InfluxDB and Redis are not SQL, and points are the common ground.
2. **Point model.** The line protocol's measurement, tags, fields and time.
3. **InfluxDB 3 client.** It writes to v2 and v3 servers; queries (SQL, InfluxQL) need InfluxDB 3.
   The client needs a token even for a server without auth.
4. **Builds on other Leyyo packages** (as pubsub-mono does): PostgreSQL on a database of
   `@leyyo/sql-postgres`; QuestDB queries with its `pg`; Redis with the node-redis of
   `@leyyo/cache-redis`, but on its own client and server: time series must survive a restart,
   and the cache's Redis keeps nothing (`cas.1.3`). MongoDB on the MongoDB driver of
   leyyo/document-mono (the developer's decision).
5. **QuestDB timestamps** are read as UTC (pg reads `timestamp` as local time otherwise).
6. **Redis stores numbers only**: a `boolean` is `1`/`0`, a string field is refused
   (`leyyo.timeseries.redis.not-a-number`).
7. **Memory database** (the developer's decision, 2026-11-07): `MemoryTimeseries` in
   `@leyyo/timeseries/testing`, with structured reads (`native.select`) instead of a SQL subset.
8. **No area or provider** in common-mono (confirmed by common-mono, 2026-11-07); the org rule is
   `mon.11.23`. Every attached database has the stereotype `timeseries`, its driver the sub-kind.
9. **No Amazon Timestream driver**: Timestream for LiveAnalytics is closed to new customers since
   2025-06-20; Timestream for InfluxDB, which AWS points them to, is reached with
   `timeseries-influx`.
10. **VictoriaMetrics here**, not in `@leyyo/app-infra`: it is a database the application writes
    to and queries; shipping the application's own metrics is the infra phase of app-infra.
11. **TDengine and Apache IoTDB** belong here, not in mqtt-mono, in a much later phase.

## 12. Open questions

1. **A common read API**: `range({ measurement, field, from, to, where, groupBy, aggregate })`
   for every driver, including Redis (`TS.MRANGE`) and MongoDB (aggregation), or reads only
   through `query` and `native`?
2. **The proposed drivers** of `workspaces.md`.
