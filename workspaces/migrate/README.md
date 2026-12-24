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

               ░██                            ░██
                                              ░██
░█████████████ ░██ ░████████░██░████░██████░████████░███████
░██   ░██   ░██░██░██    ░██░███         ░██  ░██  ░██    ░██
░██   ░██   ░██░██░██    ░██░██     ░███████  ░██  ░█████████
░██   ░██   ░██░██░██   ░███░██    ░██   ░██  ░██  ░██
░██   ░██   ░██░██ ░█████░██░██     ░█████░██  ░████░███████
                         ░██
                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 migration
🟩 seed
🟩 retention
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/timeseries-migrate

Versioned changes (migrations) and starting data (seeds) of the time series databases of
`@leyyo/timeseries`, on the shared engine of `@leyyo/migrate`: forward only, each step once,
recorded in the database itself.

## Steps

Every step is code:

```ts
import { timeseriesMigrations, timeseriesPolicies } from '@leyyo/timeseries-migrate';

timeseriesMigrations.define({
  connection: 'main',
  version: 2,
  name: 'battery-retention',
  up: (batteries) =>
    timeseriesPolicies.retain(batteries, { measurement: 'battery', keepMs: 90 * 86_400_000 }),
});
```

- **What a step does.** Tables, collections and databases through `query` or `native` (a QuestDB
  table, a MongoDB time series collection with `createMeasurement`), and retention and
  downsampling rules through `timeseriesPolicies` (see below). The tables of a TimescaleDB
  connection belong to its SQL migrations (`@leyyo/sql-migrate`), since it is a SQL connection
  too; its retention and downsampling rules may be steps here.
- **History.** On a database with atomic records (`hasRecords`: PostgreSQL, MongoDB, Redis,
  memory) the history is a record (`leyyo-migrate:history`), written atomically.
- **One pod.** `migrateLock` of `@leyyo/migrate` holds the run: the lock `migrate:<tech>/<name>`
  in the lock store the application attaches, `LockRecords.create().configure({ store: 'main' }).attach()` of
  `@leyyo/lock-records` or `LockCache.create().configure({ cache: 'main' }).attach()` of `@leyyo/lock-cache` on Redis
  (2026-12-02; a lease record of the database before, judged by the clocks of the pods). It is judged by the
  clock of the lock store, renewed every 20 seconds (a lease lasts 60) and freed at the end.
  Another pod waits up to 5 minutes, then fails with `MigrateLockTimeoutError`; the lock of a pod
  that died is taken once its lease ends. A lock lost before a step (`MigrateLeaseLostError`)
  stops the run. A run without a lock store stops with a developer error that names what to attach.
  A history whose compare-and-set fails (another runner wrote it since this one read it: the
  lock no longer guards the run) stops the run with `MigrateLeaseLostError` (2026-11-26); the
  step it just ran stays unrecorded and runs again on the next run, so steps are written to
  run again. Before, the failed write was ignored and the next steps ran as if it was recorded.
- **InfluxDB and QuestDB.** They keep plain records only, so nothing could keep two pods apart:
  their migrations run only from a task (`leyyo run timeseries.migrate` in a deploy job, one
  process), and at start they fail with `leyyo.timeseries.migrate.task-only`. The history is a
  plain record, in a store no retention removes.
- **VictoriaMetrics.** It keeps only numbers, for its retention: its migrations are refused
  (`leyyo.timeseries.no-records`); its retention is a server flag (decided 2026-11-20), and
  `timeseriesPolicies` refuses it too (below).
- **No transaction.** A failing step may leave part of its work done (and not recorded): write
  steps that may run again.

## Retention and downsampling

How long points stay and which coarser series the database keeps are steps of a migration,
versioned and reviewed with the rest of the database, never options of a connection (decided
2026-12-16). `timeseriesPolicies` sets them in a step, in each database's own way:

```ts
import { timeseriesMigrations, timeseriesPolicies } from '@leyyo/timeseries-migrate';

const DAY = 86_400_000;

timeseriesMigrations.define({
  connection: 'main',
  version: 3,
  name: 'charge-policies',
  up: async (db) => {
    // Raw readings for 30 days.
    await timeseriesPolicies.retain(db, { measurement: 'charge', keepMs: 30 * DAY });
    // Hourly averages per station for a year.
    await timeseriesPolicies.downsample(db, {
      measurement: 'charge',
      into: 'charge_1h',
      fields: ['kwh', 'voltage'],
      fn: 'avg',
      everyMs: 3_600_000,
      tags: ['station'],
      keepMs: 365 * DAY,
    });
  },
});
```

- **`retain(db, { measurement?, keepMs })`**: older points are dropped by the database. `keepMs: 0`
  keeps them for ever (it removes the retention). Running it again replaces the retention.
- **`downsample(db, { measurement, into, fields, fn, everyMs, tags, keepMs? })`**: the database
  keeps buckets of `everyMs` (aligned to the epoch) of each field in the measurement `into`, with
  `fn` (`avg`, `min`, `max`, `sum`, `count`, `first`, `last`); `range({ measurement: 'charge_1h' })`
  reads them like any measurement. `tags` says what the buckets keep: `'all'` keeps every series
  apart, a list keeps those tags and aggregates the series that differ only in the others.
  `keepMs` is the retention of the buckets. Running it again leaves an existing `into` as it is; a
  changed rule is a new `into` (drop the old one in a step of its own).
- **Checked first.** A wrong value (`keepMs` negative or not whole, `everyMs` not positive, `into`
  equal to `measurement`, no fields, a field twice, a tag that is no label name) is the developer
  error `leyyo.timeseries.invalid-policy`, before anything reaches the database.
- **Never silent.** A driver or a server that cannot hold a policy fails the step with a developer
  error (the step stays unrecorded), whose `hint` says why and `fix` what to do instead:
  `leyyo.timeseries.no-retention`, `leyyo.timeseries.no-downsampling`,
  `leyyo.timeseries.retention-scope` (a measurement where the retention holds for the whole
  database, or none where it holds per measurement), `leyyo.timeseries.downsampling-tags` (a form
  of `tags` the database cannot keep) and `leyyo.timeseries.invalid-policy` (a unit the database
  does not take). A failure of the database is one of the error classes of `@leyyo/timeseries`.

| Driver                          | `retain`                                                                   | `downsample`                                   |
| ------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------- |
| Redis (`TimeseriesRedis`)       | per measurement: `TS.ALTER ... RETENTION` on its series, kept for new ones | `TS.CREATERULE` per series, `tags: 'all'` only |
| PostgreSQL on TimescaleDB       | per measurement: `add_retention_policy`                                    | continuous aggregate, `tags` a list            |
| PostgreSQL without TimescaleDB  | `leyyo.timeseries.no-retention`                                            | `leyyo.timeseries.no-downsampling`             |
| QuestDB (`TimeseriesQuest`)     | per measurement: the table's TTL, whole hours                              | materialized view, `tags` a list               |
| InfluxDB 3 (`TimeseriesInflux`) | the whole database, whole seconds; no `measurement`                        | `leyyo.timeseries.no-downsampling`             |
| MongoDB (`TimeseriesMongo`)     | per measurement: `expireAfterSeconds`, whole seconds                       | `leyyo.timeseries.no-downsampling`             |
| VictoriaMetrics                 | `leyyo.timeseries.no-retention`                                            | `leyyo.timeseries.no-downsampling`             |
| Memory (`TimeseriesMemory`)     | recorded only (`store.retentions()`)                                       | recorded only (`store.downsamplings()`)        |

### Redis

- Every field of every tag set is a series of its own. `retain` sets `RETENTION` on the series
  the measurement has (`TS.QUERYINDEX __measurement=...`) and keeps the policy in a hash beside
  the records, `{prefix}:leyyo_timeseries_policies`, a field per measurement. A write passes the
  retention to every `TS.ADD`, which Redis reads only when it makes a series, so series made later
  take it too.
- `downsample` makes, for every series of the `fields`, a series of `into` with the same tags
  (the key `{into}:{field}:{tags}`, with `keepMs` as its retention) and a compaction rule into it.
  A series written later is made with its rules before its first sample goes in (checked once per
  series and process). A compaction covers the samples added after it: the samples a series
  already held are not aggregated, and a bucket is written once a sample of a later bucket comes.
- `tags` is `'all'`: RedisTimeSeries compacts one series into one series; a list is
  `leyyo.timeseries.downsampling-tags`. Merge tags when reading (`range` with `groupBy`).
- A connection reads the hash of the policies again at most once a minute: points of a new series
  written by another process within a minute of the step may miss its retention and rules; run
  the step before the pods that write start (`leyyo run timeseries.migrate` in a deploy job, or
  `TIMESERIES_MIGRATE_ON_START`).

### TimescaleDB

- The table is a hypertable (`create_hypertable`, in the SQL migrations). On PostgreSQL without
  the `timescaledb` extension both are refused (`no-retention`, `no-downsampling`); there is no
  job that could drop or aggregate the rows.
- `retain` replaces the table's retention policy (`remove_retention_policy`, then
  `add_retention_policy`).
- `downsample` makes the continuous aggregate `into` (`time_bucket` from the epoch, `first` and
  `last` by time, `WITH NO DATA`) with a refresh policy every bucket, and its own retention from
  `keepMs`. The policy fills it with the points already in the table on its first runs.
- A refresh over points the retention dropped drops their buckets too, so the refresh window ends
  one bucket inside the table's retention: `downsample` reads the retention of the table, and
  `retain` moves the window of the continuous aggregates of the table. A retention shorter than
  four buckets of one of them is `leyyo.timeseries.invalid-policy` (the window covers at least two
  buckets and ends one bucket back). Set the retention before or after the rule; both orders hold.

### QuestDB

- `retain` sets the TTL of the table in whole hours (`invalid-policy` otherwise). QuestDB drops
  whole partitions, so the TTL is a multiple of the table's partition: a table of `PARTITION BY
DAY` takes whole days, QuestDB refuses another with a `TimeseriesQueryError`.
- `downsample` makes the materialized view `into` (`SAMPLE BY` the bucket, the `tags` as keys),
  which QuestDB fills with the points already in the table and keeps up to date; it is
  partitioned by day (by hour when `keepMs` is not whole days) and its TTL follows `keepMs`.
  `tags: 'all'` is `leyyo.timeseries.downsampling-tags`: a view names its columns.

### InfluxDB

- InfluxDB 3 keeps one retention period per database: `retain` takes no `measurement`
  (`retention-scope` otherwise) and sets the database of the connection
  (`PUT /api/v3/configure/database`, whole seconds). A database not written yet is made with it.
  Keep measurements with another retention in a database of their own, on another connection.
- InfluxDB 3 downsamples with Python plugins of its processing engine, which a migration does not
  install: `no-downsampling`.

### MongoDB

- `retain` sets `expireAfterSeconds` of the measurement's time series collection (`collMod`;
  `'off'` for `keepMs: 0`). The collection must exist (`createMeasurement` in an earlier step); a
  missing one is a `TimeseriesQueryError`.
- MongoDB has no aggregation that runs as points come: `no-downsampling`. Run an aggregation with
  `$merge` from a scheduled job, or aggregate when reading.

### VictoriaMetrics

- One retention for the whole server, the `-retentionPeriod` flag of its start; downsampling only
  in its enterprise edition, the `-downsampling.period` flag. Neither is settable over the API, so
  both are refused (and its migrations already are, as it keeps no records). Set the flags where
  the server starts (container args, Helm values).

## Running

| How                               | What                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| `leyyo run timeseries.migrate`    | the migrations of every attached database (`leyyo migrate timeseries`)                 |
| `leyyo run timeseries.seed`       | the seeds of `DEPLOY_ENV`                                                              |
| `... --redis`                     | only the Redis database `main`; `--<tech> [name]` may repeat                           |
| `TIMESERIES_MIGRATE_ON_START`     | migrations at start (`leyyo start --migrate`), databases with atomic ones              |
| `TIMESERIES_SEED_ON_START`        | seeds at start (`leyyo start --seed`), databases with atomic ones                      |
| `TIMESERIES_MIGRATE_SHOULD_CHECK` | with `TIMESERIES_MIGRATE_ON_START` off, a check of the history at start, on by default |
| `timeseriesMigrate.migrate()`     | the same from code; `.seed(...)`                                                       |

At start, the migrations run at bootstrap right after `TimeseriesHost` has checked the config of
the connections and opened the eager ones, and the seeds at the end of bootstrap, after the
migrations; both before anything serves. They open only the connections they have steps for, on
the first record of their run: a connection left for its first call (`@leyyo/timeseries`, "When a
connection opens") that has no migration or seed stays closed and opens on its first call later.
A process started for a task (`leyyo run`) skips the settings at start; a task opens a connection
on its first call on it.

A connection attached after the migrations of the start ran gets its steps in the same start: one
attached inside a bootstrap hook is migrated (or checked) and seeded at the end of bootstrap, before
the ready stage; one attached inside a ready hook at `verify`, before the application counts as
running; its migrations always before its seeds, and a failing step stops the start
(timeseries-t228).

An optional connection (`.optional()`) that is down at start stops nothing: the other connections
get their steps, a warning is logged, and its own run when it is back, the migrations before the
seeds, retried until they succeed (timeseries-t230). A required one that is down stops the start
(timeseries-t231).

A connection attached while the application runs gets nothing by itself, since no start is left to
fail, and a developer warning says so once per connection: `leyyo.timeseries.migrate.late.source`,
with `skipped` (`migrations`, `seeds`), a `hint` and a `fix`; nothing is opened or run for it. Call
`await timeseriesMigrate.migrate(['--<tech>', name])` (and `timeseriesMigrate.seed(...)`) after the
attach (timeseries-t229).

Where the migrations do not run at start (`TIMESERIES_MIGRATE_ON_START` off, and not a task),
`TimeseriesMigrateHost` checks them instead (`TIMESERIES_MIGRATE_SHOULD_CHECK`, on by default;
`timeseriesMigrate.check()` from code): it reads the history of every database that has migrations without
the lock, its record (atomic or plain); VictoriaMetrics, which keeps none, reads as empty, and logs the warning `The history has steps the code does not` (with `versions`
and the code's `latest`) when the history holds a step the code lacks, so a pod of an older image
says its schema is ahead of it (timeseries-t215). It never creates the history: a missing one reads as
empty. A history that cannot be read is logged at `debug`. The check opens such a database at
start, as the migrations would; turn it off where a database must stay closed until its first call.

## Testing

`TimeseriesMemory` of `@leyyo/timeseries/testing` keeps its records in the process, so the
migrations of a test run with no server. It records the policies of `timeseriesPolicies` without
applying them: `db.native.retentions()` and `db.native.downsamplings()` show what the steps set. The lock takes the memory store of `@leyyo/lock`:
`locks.attachMemory()` before, `locks.$testReset()` after each test.
