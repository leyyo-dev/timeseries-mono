# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of `common-mono/docs/todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings and why it is shaped this way.

## One point for six time series databases (2026-11-07)

**Situation.** A device platform writes sensor readings to InfluxDB in one region and to
TimescaleDB in another, where the customer already runs PostgreSQL. The write code differs: line
protocol on one side, `INSERT`s on the other, and RedisTimeSeries or MongoDB would make it four.

**In NestJS.** There is no official module. Teams use `@influxdata/influxdb3-client`, `pg`,
`@questdb/nodejs-client` or node-redis directly, each with its own model of a point.

**What Leyyo offers.** One point, the model of InfluxDB's line protocol (measurement, tags,
fields, time), and one `write` on every driver: InfluxDB, PostgreSQL/TimescaleDB, QuestDB,
RedisTimeSeries, MongoDB time series collections and VictoriaMetrics.

```ts
await metrics.write([
  { measurement: 'cpu', tags: { host: 'a', region: 'eu' }, fields: { usage: 0.42 } },
]);
```

**What it brings.**

- The write path is the same whatever database a deployment uses.
- `write` checks every point, sets a missing time and sends batches of `maxBatchPoints` (5000).
- Each driver maps the point to its database (a table and columns, symbols, one Redis series per
  field, a metric `{measurement}_{field}`), documented in one table of `design.md`.

**Why it is shaped this way.** The line protocol's model is the common ground: InfluxDB and Redis
are not SQL, so a SQL base would not fit. Text queries stay available through `query` where the
database has a language (`hasQuery`), with parameters written as the database writes them.

**timeseries-u8**

## One read, raw or in buckets, on every driver (2026-11-07)

**Situation.** A dashboard needs "average CPU per host per minute for the last hour". On InfluxDB
that is `date_bin`, on TimescaleDB `time_bucket`, on QuestDB `SAMPLE BY` or `timestamp_floor`, on
Redis `TS.MRANGE`, on MongoDB a pipeline. Each version is written and tested separately.

**In NestJS.** Each query is written by hand for its database.

**What Leyyo offers.** `range` reads one field the same way on every driver and gives the same
answer: series ordered by their `groupBy` tags, points by time, buckets aligned to the epoch.

```ts
const series = await db.range({
  measurement: 'cpu',
  field: 'usage',
  from,
  to,
  where: { region: 'eu' },
  groupBy: ['host'],
  aggregate: { fn: 'avg', everyMs: 60_000 }, // avg, min, max, sum, count, first, last
});
// [{ tags: { host: 'a' }, points: [{ time, value }, ...] }, ...]
```

**What it brings.**

- One chart query for every database, with the same answer to compare.
- The work runs in the database where it speaks SQL or pipelines; for Redis, VictoriaMetrics and
  the memory database the base aggregates the raw samples.
- A wrong range (no field, a tag name that is not a label name, an unknown function) fails with
  `leyyo.timeseries.invalid-range` before anything is sent, so tag names never reach a filter
  unchecked.

**timeseries-u9**

## Built on the other Leyyo connections (2026-11-07)

**Situation.** A service already has a PostgreSQL connection for its records and wants to keep its
measurements in TimescaleDB on the same server. Opening a second pool doubles the connections.

**In NestJS.** Teams share the pool by hand, or open a second one.

**What Leyyo offers.** The PostgreSQL, MongoDB and Redis drivers build on `@leyyo/sql-postgres`,
`@leyyo/document-mongodb` and `@leyyo/cache-redis`: their configs fall back to the root's keys
(secrets excepted), and an attached root connection with the same parameters is shared
(`shareOf`) when the connection opens, an eager root too, and one that names the default
`connectionScope: 'process'`; otherwise the driver opens and closes
one of its own.

**What it brings.**

- One pool per server, not one per package.
- One copy of `pg`, `mongodb` and node-redis in the process.
- Time series on Redis use a client and server of their own: the cache's Redis keeps nothing on
  disk, and measurements must survive a restart.

**timeseries-u10** timeseries-t163, timeseries-t105

## Never a silent cut (2026-11-15)

**Situation.** A query over a year of raw samples reads millions of rows into memory, or a client
cuts the answer at its own limit and the chart shows a gap nobody notices.

**In NestJS.** Limits are whatever each client does.

**What Leyyo offers.** `maxRows` (100 000 by default) on every driver: one more row stops the read
with `TimeseriesTooManyRowsError`, never a cut answer. Drivers stop while reading (cursors,
streams, `LIMIT` of `maxRows + 1`), and the base checks every result. `timeoutMs` (5 minutes)
bounds every call and the open.

**What it brings.**

- A result is complete, or the call fails and says why.
- The fix is visible: aggregate, page by time, or raise the limit.
- A shutdown during a probe leaves no client open: `connect` keeps its open in flight and `close`
  waits for it.

**timeseries-u11**

## One set of errors (2026-11-07)

**Situation.** InfluxDB answers HTTP statuses, PostgreSQL SQLSTATEs, Redis its own replies, the
QuestDB sender socket errors.

**In NestJS.** Library errors pass through as they are.

**What Leyyo offers.** Six classes in `@leyyo/timeseries`: `TimeseriesUnavailableError` (503),
`TimeseriesTimeoutError` (504), `TimeseriesQuotaError` (429), `TimeseriesAuthenticationError`,
`TimeseriesQueryError` (with `TimeseriesTooManyRowsError` under it) and `TimeseriesDatabaseError`.
The PostgreSQL driver maps through the SQLSTATE mapping of `@leyyo/sql-postgres`.

**What it brings.**

- One handler for every database.
- Only an unreachable server marks an optional connection down; a busy server is reached, so its
  errors leave the connection up.

**timeseries-u12**

## A memory database and a shared suite (2026-11-07)

**Situation.** Code that writes points needs tests without an InfluxDB container.

**In NestJS.** Teams mock the client.

**What Leyyo offers.** `@leyyo/timeseries/testing` ships `TimeseriesMemory` and `timeseriesSuite` (of `@leyyo/timeseries-testing`).
The memory database keeps points across `close` and `connect`, merges a point of the same series
and time like InfluxDB, and is read with `range` or the structured `native.select`, never a
parsed subset of SQL. The suite runs against it always and against each server when its URL is
set.

```ts
const metrics = TimeseriesMemory.create('metrics').configure({}).attach();
await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
metrics.native.select({ measurement: 'cpu', tags: { host: 'a' }, from, to });
```

**What it brings.**

- Fast service tests, with a fake that behaves like the drivers because it passes the same suite.

**timeseries-u13**

## Named connections in the lifecycle (2026-11-07)

**Situation.** A service writes to InfluxDB and reads from VictoriaMetrics; both must be opened,
closed at shutdown and show up in health checks and metrics.

**In NestJS.** A provider per client, lifecycle hooks, Terminus indicators and metrics by hand.

**What Leyyo offers.** The `dsr` pattern: `create(name)`, `.configure(...)`, `.native(...)`,
`.attach()`; the pool `timeseries`; `@InjectTimeseries`; `TimeseriesHost` puts every connection
into the lifecycle: it opens on its first call (at bootstrap when eager) and closes at shutdown.

```ts
TimeseriesInflux.create('metrics').configure(TIMESERIES_INFLUX_CONFIG).attach();

class MetricService {
  @InjectTimeseries(TimeseriesInflux, 'metrics')
  accessor metrics!: TimeseriesInflux;
}
```

**What it brings.**

- A health check per connection (`timeseries-<name>`) and the metrics
  `timeseries_operations_total` and `timeseries_operation_duration_seconds`, without code.
- `timeseries.hook(...)` tells hooks and transports when a connection opened or closed; a driver
  that shares a root connection names it in `sharedWith`.

**timeseries-u14**

## Migrations of a time series database, one pod at a time or one job (2026-11-20)

**Situation.** The battery readings of Velo's rental e-bikes get an hourly downsampling rule and a
retention of 90 days for the raw points. Three pods start at once after the deploy.

**In NestJS.** Retention and downsampling rules are set by hand or by a script in CI; nothing
records which database has which rule.

**What Leyyo offers.** `@leyyo/timeseries-migrate`, on the engine of the other areas: steps in
code by version, once each, with a history in the database. PostgreSQL, MongoDB and Redis hold the
history in a record and `migrateLock` of `@leyyo/lock` keeps the pods apart (a lease record until
2026-12-02), so the pods may run them at start; InfluxDB 3 and QuestDB keep a plain history and
run them from a deploy task; VictoriaMetrics, whose retention is a server flag, refuses them.

```ts
timeseriesMigrations.define({ connection: 'main', version: 2, name: 'battery-ttl', up });
// leyyo migrate timeseries --quest   in the deploy job
```

**What it brings.**

- A rule is made once per deploy, recorded beside the series.
- A database that cannot keep a history says so instead of losing it to its retention.
- A pod that does not run them reads the history at start without the lock and warns when it
  holds a step the code lacks (a pod of an older image on a newer schema; 2026-12-18,
  `TIMESERIES_MIGRATE_SHOULD_CHECK`).

**Why it is shaped this way.** A history kept as points would expire with the retention and run
every step again; the plain records live in a store without one.

**timeseries-u15** timeseries-t215

## Range options: fill, several fields, limit (planned, todo [3])

**Situation.** A chart wants empty buckets filled, or two fields of a measurement in one call.

**What is planned.** `range` options to fill empty buckets (`fill`), read several fields at once
and set a `limit`. Today `range` reads one field and gives only the buckets that have points.

**timeseries-u16**

## Retention and downsampling rules in the setup (planned, todo [4])

**Situation.** Raw samples must be kept for a week and minute averages for a year. Redis has
`RETENTION`, TimescaleDB its policies, each set its own way.

**What is planned.** Retention and downsampling as setup options, if they are wanted in Leyyo
rather than in migrations. Today they are set through `query` or `native`.

**timeseries-u17**

## A time series connection that opens on its first call (2026-11-27)

**Situation.** A service attaches an InfluxDB connection for its device readings and a QuestDB
connection that only a nightly report reads. Its pods start often (autoscaling, deploys), and every
start loads `@influxdata/influxdb3-client`, `@questdb/nodejs-client` and `pg`, connects to both
servers and pings them, though most pods never touch QuestDB before they are replaced. A CLI task
of the same image pays the same to write one point.

**In NestJS.** There is no official module: teams make each client in a provider factory, which
runs when the module starts. The library is imported with the module, and whether the client
connects at start or on its first call depends on each client and on the code around it.

**What Leyyo offers.** A connection opens on its first `write`, `query`, `range`, `ping` or
record; its config is still read and checked at start, with every other section, so a missing key
stops the start. The driver loads its library only when the connection opens, and keeps it out of
its main entry (`@leyyo/timeseries-influx/sdk`, `@leyyo/timeseries-quest/sdk`).
`.configure({ eager: true })`, `TIMESERIES_QUEST_EAGER` or `TIMESERIES_EAGER` opens it at
bootstrap again where that matters more; the PostgreSQL, MongoDB and Redis drivers also read the
key of their root (`SQL_POSTGRES_EAGER`, ...). The memory database, the test database, still opens
at start.

```ts
TimeseriesInflux.configure(TIMESERIES_INFLUX_CONFIG); // checked at start, opened by its first call
TimeseriesQuest.named('reports').configure(TIMESERIES_QUEST_CONFIG); // TIMESERIES_QUEST_REPORTS_EAGER=true to open it at start

await timeseries.get().write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
```

**What it brings.**

- A pod that never uses a connection never connects nor loads its library; the start is shorter.
- The health check is `UP` without a ping until the connection opens, so a connection nobody used
  yet never takes a pod out of traffic.
- Concurrent first calls share one open.
- A first open that fails costs one call: a required connection fails it and tries again on its
  next; an optional one is marked down, fails its calls at once and is opened again in the
  background.
- The cost moves to the first call: it pays the connect and the load, and a wrong secret or an
  unreachable server shows there, not at start. `TIMESERIES_EAGER=true` brings the start-time
  check back without a code change.
- Migrations and seeds at start open only the connections they have steps for.
- A connection attached in a later hook of the start is migrated before it is seeded, before the
  application counts as running; one attached while it runs is warned of (2026-12-24).
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API; the open on the
  first call stays as it is.

**timeseries-u164** timeseries-t160, timeseries-t161, timeseries-t162, timeseries-t163, timeseries-t228, timeseries-t229

**timeseries-d167** timeseries-t165 — `connectionScope: 'request'` on a driver that runs `process`
only: refused at attach, or at start when the options come from a config, never ignored.

**timeseries-e168** timeseries-t166 — A driver that lists `request` in its `connectionScopes` runs
per request, and a connection of that scope still opens on its first call, also on a driver that is
eager by default.

**timeseries-d169** timeseries-t166 — `eager` with `connectionScope: 'request'`: refused
(`leyyo.timeseries.eager-request`), the option at attach, or `TIMESERIES_EAGER=true` at start; never
ignored.

## Buckets of VictoriaMetrics counted as buckets (2026-12-18)

**Situation.** A dashboard of a fleet reads the five-minute averages of a month of CPU samples,
taken every ten seconds, from VictoriaMetrics: about 8600 buckets per host, from more than 250000
raw samples. Bucketed in the process, the range read every raw sample and stopped at `maxRows`
(100000) though its answer is small; the same range on InfluxDB or Redis passed.

**In NestJS.** There is no module: teams write the MetricsQL of each aggregate by hand and call
`query_range`, where a step looks back (`(t - step, t]`), so its buckets are one step off the
epoch buckets of the other databases, and the buckets of the last 30 seconds repeat the value
before.

**What Leyyo offers.** `range` with `aggregate` runs in VictoriaMetrics: MetricsQL rollups over
the buckets, read at the end of each bucket with `offset 1ms`, so a bucket is `[b, b + everyMs)` as
on every driver; buckets cut by `from` or `to` from instant queries of their own part, and
`maxRows` counts the buckets. `first` and `last` still read the raw points.

**What it brings.** One range gives the same buckets, and the same `maxRows`, on every driver
that aggregates in the database.

**timeseries-u212** timeseries-t211, timeseries-t214

- **timeseries-e213** timeseries-t211 — the first and the last bucket of a range whose `from` and
  `to` are not on the epoch buckets hold only the points inside the range, read by instant
  queries over `[from, first bucket end)` and `[last bucket start, to)`.
- **timeseries-e217** timeseries-t26 — points just written are not in a range yet: VictoriaMetrics
  shows them some seconds later (and keeps the empty answer of a selector asked too early for
  some seconds more). The driver does not flush; a test calls `/internal/force_flush` through
  `db.native` before it reads (`settle` of the contract suite).
