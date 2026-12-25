<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
   ░██   ░██                                                     ░██
   ░██
░████████░██░█████████████  ░███████  ░███████  ░███████ ░██░████░██ ░███████  ░███████
   ░██   ░██░██   ░██   ░██░██    ░██░██       ░██    ░██░███    ░██░██    ░██░██
   ░██   ░██░██   ░██   ░██░█████████ ░███████ ░█████████░██     ░██░█████████ ░███████
   ░██   ░██░██   ░██   ░██░██              ░██░██       ░██     ░██░██              ░██
    ░████░██░██   ░██   ░██ ░███████  ░███████  ░███████ ░██     ░██ ░███████  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 metrics
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/timeseries

The time series base of the Leyyo platform for Node.js. A driver (`@leyyo/timeseries-influx`,
`@leyyo/timeseries-postgres`, ...) creates a named connection; this package gives every connection
the same setup, the same `write` and `query`, the same errors, and puts them into the lifecycle
and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectTimeseries, type TimeseriesBase } from '@leyyo/timeseries';
import { TIMESERIES_INFLUX_CONFIG, TimeseriesInflux } from '@leyyo/timeseries-influx';

TimeseriesInflux.named('metrics').configure(TIMESERIES_INFLUX_CONFIG); // TIMESERIES_INFLUX_METRICS_*

@Injectable()
class MetricService {
  @InjectTimeseries('metrics')
  accessor metrics!: TimeseriesBase;

  async record(host: string, usage: number): Promise<void> {
    await this.metrics.write([{ measurement: 'cpu', tags: { host }, fields: { usage } }]);
  }
}
```

- Every driver is `Timeseries{Driver}` and extends `TimeseriesBase`; its setup takes one
  `.configure(...)` (the options, or the config's token, class or an arrow returning it), an
  optional `.native(...)` with the library's own options, and `.attach()`. The name is `main`
  without one; another name reads `TIMESERIES_{DRIVER}_{NAME}_*`.
- `maxBatchPoints` (5000) is an option of every driver (`TIMESERIES_{DRIVER}_MAX_BATCH_POINTS`).
- `maxRows` (100000) is an option of every driver (`TIMESERIES_{DRIVER}_MAX_ROWS`): the most rows
  one `range` or `query` reads. One more stops the read with `TimeseriesTooManyRowsError` (a
  `TimeseriesQueryError`, with `maxRows` in its params); nothing is cut silently. See "Large
  results" below.
- `timeoutMs` (5 minutes; `0` for no limit) is an option of every driver
  (`TIMESERIES_{DRIVER}_TIMEOUT_MS`, `dsr.10.3`): a call that takes longer fails with
  `TimeseriesTimeoutError` (the connection stays up), an open with `TimeseriesUnavailableError`.
  The default of Redis is 30 seconds.
- PostgreSQL, MongoDB and Redis run on a connection of `@leyyo/sql-postgres`,
  `@leyyo/document-mongodb` and `@leyyo/cache-redis` (`dsr.5`): their configs fall back to
  `SQL_POSTGRES_*`, `DOCUMENT_MONGODB_*` and `CACHE_REDIS_*` (secrets excepted), and an attached
  connection with the same parameters is shared instead of opening another, when the connection
  opens (`eager` is not a parameter: an eager root is shared too). Naming
  `connectionScope: 'process'` (the default) on one side only is no other parameter, so that
  connection is still shared.
- `eager` is an option of every driver (`TIMESERIES_{DRIVER}_EAGER`): the connection opens at
  bootstrap instead of on its first call. See "When a connection opens" below.

| Member                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `write(points)`                                                                         | points (measurement, tags, fields, time), in batches                                                                                                                                                                                                                                                                                                                                                                   |
| `range({ measurement, field, from, to, where?, groupBy?, aggregate?, limit?, order? })` | the same read on every driver: raw points or epoch buckets (avg, min, max, sum, count, first, last), one series per groupBy and field (`field` takes a list; each field is one query, all at once); `aggregate.fill` gives empty buckets a number or the value before (`'previous'`), every bucket counted toward `maxRows`; `limit` cuts each series to its first points in `order` (`asc`, or `desc` for the newest) |
| `query(text, params?)`                                                                  | a query in the database's language, where `hasQuery` is true                                                                                                                                                                                                                                                                                                                                                           |
| `native`                                                                                | the library's client, for everything else                                                                                                                                                                                                                                                                                                                                                                              |
| `ping()`                                                                                | the health check (`timeseries-<name>` in `healthChecks`)                                                                                                                                                                                                                                                                                                                                                               |
| `mapError(e, op?)`                                                                      | turns an error of `native` into the classes below                                                                                                                                                                                                                                                                                                                                                                      |
| `timeseries.get(name?)`, `timeseries.get(Class, name?)`                                 | the connection of a name, typed by its class                                                                                                                                                                                                                                                                                                                                                                           |

Errors: `TimeseriesUnavailableError` (503, the only one that marks an optional connection down),
`TimeseriesTimeoutError` (504), `TimeseriesQuotaError` (429), `TimeseriesAuthenticationError`,
`TimeseriesQueryError` and `TimeseriesDatabaseError` (500). The original error is the cause.
Drivers share `timeseriesDriverTool` (typed `TimeseriesDriverTool`: socket error codes, tag values,
SQL names, number fields).

`@leyyo/timeseries/testing` has `TimeseriesMemory`, a database in memory for tests of code that
writes points (reads with `native.select({ measurement, tags, from, to })`), and
`timeseriesSuite` (of `@leyyo/timeseries-testing`), the tests every driver passes. The
memory database opens at bootstrap (it reads no server and no secret), so its `native` reads right
after the start; `eager: false` leaves it for its first call.

## Records

A record is a small keyed text the driver keeps beside the series (`leyyo_timeseries_records`),
for leases, locks and histories; `@leyyo/timeseries-migrate` keeps its lease and its history in
them. There are two kinds:

| Kind                      | Databases                          | Calls                                   |
| ------------------------- | ---------------------------------- | --------------------------------------- |
| atomic (`hasRecords`)     | PostgreSQL, MongoDB, Redis, memory | `getRecord`, `setRecordIf`, `setRecord` |
| plain (`hasPlainRecords`) | InfluxDB 3, QuestDB                | `getRecord`, `setRecord` (one writer)   |
| none                      | VictoriaMetrics                    | refused (`leyyo.timeseries.no-records`) |

```ts
if (batteries.hasRecords) {
  const taken = await batteries.setRecordIf('lease:downsample', undefined, `${pod}|${until}`);
}
```

- `setRecordIf(key, expected, next)` writes only while the record holds `expected` (`undefined`:
  while it is missing), atomically; `next` `undefined` removes it. A write that lost to another is
  `false`, as a value that differs is.
- `setRecord(key, value)` overwrites, for one process that is the only writer (a deploy task). The
  plain records live where no retention removes them: a QuestDB table without a TTL, a database
  of their own on InfluxDB 3 (`leyyo_timeseries_records`, created with no retention period).
- VictoriaMetrics keeps only numbers, for its retention, so it has none.
- Retention and downsampling rules (`TimeseriesRetention`, `TimeseriesDownsampling`) are set by the
  steps of `@leyyo/timeseries-migrate` (`timeseriesPolicies`), never by the options of a
  connection; its README tells what each driver does with them. `TimeseriesMemory` records them
  in its store (`retentions()`, `downsamplings()`) without applying them.
- Keys are letters, digits and `:._-`, at most 200 characters
  (`leyyo.timeseries.invalid-record-key`).
- The shared suite checks them (`[n.5] records`, each test for its kind).

## Hooks

The application attaches hooks that are told when a connection opens and closes (`docs/hooks.md`
of leyyo/common-mono):

```ts
timeseries.hook({ opened: (e) => registry.add(e), closed: (e) => registry.remove(e) }); // a TimeseriesHook
timeseries.hook(httpHookTransport(client), { digestKey: { id: 'k1', secret } }); // or a transport
```

- `opened` (channel `timeseries.opened`), after a connection opened: `area` (`timeseries`), `tech`, `name`,
  the driver class, how `.configure(...)` was given (and the config's FQN, prefix and key sources),
  the resolved options in `fields`, `omitted`, `hasNative` and `openedAt`. A `@Secret()` field of
  the driver's config goes out as an HMAC-SHA256 digest with the `digestKey`, never in clear (timeseries-t88);
  without a key it is left out and named in `omitted`, as objects only code gives are (timeseries-t89). A connection that shares another repo's connection (`dsr.5.5`) says so in `sharedWith`
  (that pool's area and name).
- `closed` (channel `timeseries.closed`), after it closed: `area`, `tech`, `name`, `closedAt` and
  `openMs`.
- Hooks run after the work, never awaited by it; a failing hook is logged and dropped (timeseries-t180). Nothing is
  built while no hook is attached. Only the application attaches (`attachGuard`). Memory
  connections report too.

A hook is attached at three levels (`docs/hooks.md` of leyyo/common-mono, section 1.1):

| Level             | Call                                                                 |
| ----------------- | -------------------------------------------------------------------- |
| every data source | `sourceHooks.hook(h, { override? })` of `@leyyo/core`                |
| the area          | `timeseries.hook(h, { override? })`                                  |
| one connection    | `TimeseriesInflux.create('metrics').configure(...).hook(h).attach()` |

A connection without hooks of its own sends to every default (every data source, then the area).
A connection with hooks of its own (`.hook(...)` may be called several times) sends only to them,
unless a default was attached with `override: true`: that one takes its events and its own hooks
are skipped.

## When a connection opens

A connection opens on its first call unless it is eager:

| Connection                                                                            | Opens                                                                                     |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| eager: `.configure({ eager: true })`, `TIMESERIES_{DRIVER}_EAGER`, `TIMESERIES_EAGER` | at bootstrap                                                                              |
| `TimeseriesMemory`, unless `eager: false`                                             | at bootstrap (see `@leyyo/timeseries/testing` above)                                      |
| any other                                                                             | on its first `write`, `query`, `range`, `ping`, `getRecord`, `setRecordIf` or `setRecord` |

```ts
TimeseriesInflux.configure(TIMESERIES_INFLUX_CONFIG); // checked at start, opened by its first call
TimeseriesInflux.named('sensors').configure({ ...options, eager: true }); // opened at bootstrap
```

- The config of every connection is read and checked at bootstrap, opened or not: a missing or
  wrong key stops the start (`ConfigLoadError`) though nothing connects.
- A connection may be attached later than that: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config, loaded with `await import(...)`), or while the
  application runs. `TimeseriesHost` takes it in as it is attached, nothing to declare: its first
  call opens it, it has its health check and closes at shutdown. During the start its config is
  checked and an eager one opened before the application runs, so a wrong key or an unreachable
  server still stops the start (the `ready` or `verify` hook `TimeseriesHost.connectLate`); while
  the application runs such a failure is logged as an error and the call fails (timeseries-t223 …
  timeseries-t225). `@OnBootstrap({ before: [TimeseriesHost] })` is not needed for it (it works
  too). The module of `@leyyo/timeseries` (or a driver) must be imported before `lifecycle.start()`,
  as for every class with hooks: a host first loaded by an `import()` inside a hook never joins the
  start.
- A config reference the driver cannot read is a developer error with core's keys, the same in every
  area: `leyyo.core.config.no-config` when the setup is built (`.attach()`, or the start for a setup
  that is not attached) and the driver has no config, so it takes options only, or its config is not
  a `@Config` class (for a name other than `main`); `leyyo.core.config.wrong-config` when the
  options are read at start and the reference names another driver's config. Both carry `area`
  (`timeseries`) and `name` (the connection) in their params; `wrong-config` adds `expected` and
  `actual`, the two config classes.
- A connection that opens on its first call loads its driver's library then (the driver imports it
  with `await import(...)`), so a process whose connection is never used never loads
  `@influxdata/influxdb3-client`, `@questdb/nodejs-client` or `pg` (timeseries-t182, timeseries-t183). That first call pays the
  connect and the load, and a wrong password or an unreachable server shows on it, not at start.
  Concurrent first calls share one open.
- A first open that fails costs that call: a required connection fails it with the mapped error
  (`TimeseriesUnavailableError` for a refused connection) and tries again on its next call; an
  optional one is marked down, fails its calls at once and is opened again in the background (see
  "Optional connections").
- `TIMESERIES_EAGER` (`TimeseriesConfig`, `TIMESERIES_CONFIG`) wins over
  `TIMESERIES_{DRIVER}_EAGER` and `eager` of every connection: `true` opens every connection at
  bootstrap, `false` leaves every one for its first call, the memory database too. Turn it on where
  a late credential error or the cost of the first call matters more than a faster start.
- A connection named other than `main` reads its own key, `TIMESERIES_{DRIVER}_{NAME}_EAGER`
  (`TIMESERIES_INFLUX_SENSORS_EAGER`). The PostgreSQL, MongoDB and Redis drivers fall back to the
  key of their root (`SQL_POSTGRES_EAGER`, `DOCUMENT_MONGODB_EAGER`, `CACHE_REDIS_EAGER`) when
  their own is not set.
- `.native` of a connection that has not opened yet throws `leyyo.timeseries.not-open`: read it
  after a call on the connection, `await timeseries.get('sensors').connect()` before it, or make
  the connection eager.
- The migrations and seeds of `@leyyo/timeseries-migrate` that run at start open only the
  connections they have steps for.
- After shutdown nothing opens a connection again: its calls fail with `TimeseriesUnavailableError`.
- **Behaviour change (2026-12-25):** an open that a caller gives up at `CONNECTIONS_OPEN_TIMEOUT_MS` is
  aborted: it fails at once with `TimeseriesUnavailableError` (reason `aborted`), the next call opens again
  instead of waiting for the hung one, and a client that still opens later is closed (timeseries-t238,
  timeseries-t239). A caller that joins an open in flight
  gives up at its own `signal`, while the open goes on (timeseries-t251).
  The late client closes only what it opened, never the pool or the database of the live one
  (PostgreSQL timeseries-t248, MongoDB timeseries-t249).
- `connection.$leyyo.isEager()` tells what the settings decided, once the config is loaded.

### Connection scope

`connectionScope` of the options (`TimeseriesOptions`, a `TimeseriesConnectionScope`) says how long
the client lives: `process` (the default) opens it once (at bootstrap when a connection is eager,
else on its first call) and shares it with every call until shutdown, so `native` is one object for
the process. `request` is for runtimes that forbid reusing a socket across requests (Cloudflare
Workers): one client per request, so `native` belongs to the request that reads it and is never kept
in a field or across requests. `connection.connectionScope` tells the scope, once the config is
loaded for a connection that reads its config.

- It is given in code only (`.configure({ connectionScope })`): no driver config reads it, since it
  follows the runtime, not the deployment.
- Every driver runs `process` only today, `TimeseriesMemory` included. `request` on one is the
  developer error `leyyo.timeseries.unsupported-scope`, never ignored: at `.attach()` for options in
  code, or at start when a driver turns the values of its config into options that ask for it
  (timeseries-t165). A driver that runs per request adds `request` to its `connectionScopes`.
- A request connection never opens at start: `eager: true` with it is the developer error
  `leyyo.timeseries.eager-request` at `.attach()`, and so is `TIMESERIES_EAGER=true` at start; a
  driver that is eager by default (the memory database) is left for its first call (timeseries-t166).
- A connection that shares a root (PostgreSQL, MongoDB, Redis) still shares it when one side names
  `connectionScope: 'process'` and the other leaves it out.

## Optional connections

Every connection is required: an eager one that cannot open at bootstrap stops the start, and one
left for its first call fails that call. A connection the application can run without says so
where it is defined:

```ts
TimeseriesInflux.named('sensors').configure(TIMESERIES_INFLUX_CONFIG).optional();
```

When it cannot open (at bootstrap or on its first call), it is logged once as down (`connections`
of `@leyyo/core`) and tried again in the background; its operations fail at once with
`TimeseriesUnavailableError` until it is back,
logged once too. An operation that fails with `TimeseriesUnavailableError` marks it down the same
way. Its health check shows `required: false`, and `usedBy` lists the classes that inject it
(`@InjectTimeseries`).

## Health and metrics

`TimeseriesHost` gives every connection a non-critical health check, `timeseries-<name>`
(`ping()`), through `healthChecks` of `@leyyo/core`; an optional connection that has not opened yet
is `UP` (`connection: idle`) without a ping, which never opens it, while a required one is opened by
its check, so a server that is down reads `DOWN` before the first call (timeseries-t160). `timeseriesMetrics` measures the
operations through `metricFactory` of `@leyyo/core`, in the base, so every driver is covered:

| Metric                                  | Labels                       |
| --------------------------------------- | ---------------------------- |
| `timeseries_operations_total`           | `connection`, `op`, `result` |
| `timeseries_operation_duration_seconds` | `connection`, `op`           |

`op` is `write`, `query`, `range` or `ping`; `result` is `ok` or `error`. A write counts once,
whatever number of batches it sends. Measurements, tags and query text are never labels (timeseries-t181). The checks
run and the metrics reach the metrics endpoint once the application imports `@leyyo/app-infra`,
which plugs into these contracts; without it nothing is checked or measured.

<!-- lists:start -->

## Environment variables

| Key                | Type                 | Default    | Secret | Aliases |
| ------------------ | -------------------- | ---------- | ------ | ------- |
| `TIMESERIES_EAGER` | boolean \| undefined | (optional) |        |         |

`TimeseriesConfig` (`TIMESERIES_CONFIG`), for every time series connection of the process; it
wins over the same key of a driver's config (`TIMESERIES_{DRIVER}_EAGER`) and over
`.configure(...)`.

## Large results

A raw `range` over a long window, or a query without a bound, would hold every row in memory.
So each read stops at `maxRows` (100000 by default) with `TimeseriesTooManyRowsError`, while it
reads where the driver can: InfluxDB and MongoDB close their stream or cursor at `maxRows + 1`;
QuestDB and PostgreSQL count the rows as they arrive and drop the connection at `maxRows + 1`, and
`range` asks for `LIMIT maxRows + 1`; Redis counts the series first (`TS.QUERYINDEX`) and gives
each an equal share of `maxRows + 1` (`COUNT`), reading again only a series that filled its share,
so the samples read stay near `maxRows` in all; when more series match than `maxRows`, it reads
them with `TS.RANGE` in rounds of 500 and stops at the limit, never all of them at once (timeseries-t143).
VictoriaMetrics answers in one JSON document, so its body is read up to the bytes `maxRows` rows
take (64 bytes a row, over 1 MiB for the labels of the series) and the reading stops there with
the same error; within that, the rows are checked once the answer is read. To read more:

- aggregate: `range({ ..., aggregate: { fn: 'avg', everyMs: 60_000 } })` gives one row per bucket
  and series, or `GROUP BY` / `date_bin` / `SAMPLE BY` in a query. InfluxDB, MongoDB,
  PostgreSQL, QuestDB, Redis and VictoriaMetrics aggregate in the database, so there `maxRows`
  counts the buckets (Redis with `TS.MRANGE ... ALIGN 0 AGGREGATION`, the series of one `groupBy`
  group merged; only `first` and `last` over several series of a group, or more series than
  `maxRows`, read the raw points there; VictoriaMetrics with MetricsQL rollups, all but `first` and
  `last`, which read the raw points). The memory database reads the raw points and buckets them in
  the process, so there `maxRows` counts the raw points of the window, the bound of what the
  process holds: page such a window by time;
- page by time: read `[from, from + step)`, then the next step, so each window stays under the
  limit;
- page a query with `LIMIT n OFFSET m` (or a moving time bound, faster on a large table);
- or raise `maxRows` (`TIMESERIES_{DRIVER}_MAX_ROWS`) where the memory allows it.

**Behaviour change (2026-12-25):** `maxRows` holds for the points `aggregate.fill` makes in all series
together, after `limit`, not only for one series: a fine bucket over a long time and many series
stops with `TimeseriesTooManyRowsError` instead of filling the memory (timeseries-t241).

A `write` that ran out of `timeoutMs` sends none of its batches that are still to go
(timeseries-t240); before, it went on in the background after its caller got the error. The batch on its
way may still be written, so a write that is sent again can meet its own points.

## Errors

The error classes the package defines.

| Error                           | Status | Extends                   | Message                                                                            |
| ------------------------------- | ------ | ------------------------- | ---------------------------------------------------------------------------------- |
| `TimeseriesAuthenticationError` | 500    | `BaseError`               | Time series database {{connection}} refused the credentials or a grant ({{op}})    |
| `TimeseriesDatabaseError`       | 500    | `BaseError`               | Time series database {{connection}} failed ({{op}})                                |
| `TimeseriesQueryError`          | 500    | `BaseError`               | Time series database {{connection}} refused the query or the points ({{op}})       |
| `TimeseriesQuotaError`          | 429    | `TooManyRequestsError`    | Time series database {{connection}} refused the call: a limit was reached ({{op}}) |
| `TimeseriesTimeoutError`        | 504    | `GatewayTimeoutError`     | Time series database {{connection}} did not finish the call in time ({{op}})       |
| `TimeseriesTooManyRowsError`    | 500    | `TimeseriesQueryError`    | Time series database {{connection}} gave more than {{maxRows}} rows ({{op}})       |
| `TimeseriesUnavailableError`    | 503    | `ServiceUnavailableError` | Time series database {{connection}} is unavailable ({{op}})                        |

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                  | Message                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `leyyo.timeseries.ambiguous-share`    | Several connections have the parameters of this time series connection                                              |
| `leyyo.timeseries.duplicate-name`     | A time series connection of this name is already attached                                                           |
| `leyyo.timeseries.eager-request`      | \<driver> (\<name>) opens a client per request and cannot open at start (\<given>)                                  |
| `leyyo.timeseries.invalid-name`       | A time series connection name is kebab-case                                                                         |
| `leyyo.timeseries.invalid-option`     | timeoutMs is an integer from 0 to 2147483647 / maxRows is a positive integer / maxBatchPoints is a positive integer |
| `leyyo.timeseries.invalid-point`      | A point needs a measurement and at least one field                                                                  |
| `leyyo.timeseries.invalid-policy`     |                                                                                                                     |
| `leyyo.timeseries.invalid-range`      | A range \<problem>                                                                                                  |
| `leyyo.timeseries.invalid-record-key` | Invalid record key: \<key>                                                                                          |
| `leyyo.timeseries.missing-options`    | A time series setup needs .configure(...) before .attach()                                                          |
| `leyyo.timeseries.no-downsampling`    | \<tech> (\<name>) has no downsampling that a migration can set                                                      |
| `leyyo.timeseries.no-query`           | This time series database runs no text queries; use its native client                                               |
| `leyyo.timeseries.no-records`         | \<tech> (\<name>) keeps no records of this kind                                                                     |
| `leyyo.timeseries.no-retention`       | \<tech> (\<name>) has no retention that a migration can set                                                         |
| `leyyo.timeseries.not-found`          | No time series connection of this name                                                                              |
| `leyyo.timeseries.not-open`           | The native client exists once the connection is open                                                                |
| `leyyo.timeseries.unsupported-scope`  | \<driver> (\<name>) does not run with the connection scope \<scope>                                                 |
| `leyyo.timeseries.wrong-class`        | The time series connection of this name is of another class                                                         |

## Literals

| Type                        | List                             | Values                                               |
| --------------------------- | -------------------------------- | ---------------------------------------------------- |
| `TimeseriesAggregate`       | `TimeseriesAggregateItems`       | `avg`, `min`, `max`, `sum`, `count`, `first`, `last` |
| `TimeseriesConnectionScope` | `TimeseriesConnectionScopeItems` | `process`, `request`                                 |

<!-- lists:end -->
