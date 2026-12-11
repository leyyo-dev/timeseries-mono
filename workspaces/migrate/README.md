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
import { timeseriesMigrations } from '@leyyo/timeseries-migrate';

timeseriesMigrations.define({
  connection: 'main',
  version: 2,
  name: 'battery-ttl',
  up: async (batteries) => {
    await batteries.query('ALTER TABLE battery SET TTL 90 DAYS');
  },
});
```

- **What a step does.** A QuestDB table and its TTL, an InfluxDB 3 database and its retention, a
  RedisTimeSeries key with its retention and downsampling rules, a MongoDB time series
  collection, through `query` or `native`. The tables of a TimescaleDB connection belong to its
  SQL migrations (`@leyyo/sql-migrate`), since it is a SQL connection too.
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
  (`leyyo.timeseries.no-records`); its retention is a server flag (decided 2026-11-20).
- **No transaction.** A failing step may leave part of its work done (and not recorded): write
  steps that may run again.

## Running

| How                            | What                                                                      |
| ------------------------------ | ------------------------------------------------------------------------- |
| `leyyo run timeseries.migrate` | the migrations of every attached database (`leyyo migrate timeseries`)    |
| `leyyo run timeseries.seed`    | the seeds of `DEPLOY_ENV`                                                 |
| `... --redis`                  | only the Redis database `main`; `--<tech> [name]` may repeat              |
| `TIMESERIES_MIGRATE_ON_START`  | migrations at start (`leyyo start --migrate`), databases with atomic ones |
| `TIMESERIES_SEED_ON_START`     | seeds at start (`leyyo start --seed`), databases with atomic ones         |
| `timeseriesMigrate.migrate()`  | the same from code; `.seed(...)`                                          |

At start, the migrations run at bootstrap right after `TimeseriesHost` has checked the config of
the connections and opened the eager ones, and the seeds at the end of bootstrap, after the
migrations; both before anything serves. They open only the connections they have steps for, on
the first record of their run: a connection left for its first call (`@leyyo/timeseries`, "When a
connection opens") that has no migration or seed stays closed and opens on its first call later.
A process started for a task (`leyyo run`) skips the settings at start; a task opens a connection
on its first call on it.

## Testing

`TimeseriesMemory` of `@leyyo/timeseries/testing` keeps its records in the process, so the
migrations of a test run with no server. The lock takes the memory store of `@leyyo/lock`:
`locks.attachMemory()` before, `locks.$testReset()` after each test.
