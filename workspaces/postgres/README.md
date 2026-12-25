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

                                ░██
                                ░██
░████████  ░███████  ░███████░████████░████████░██░████░███████  ░███████
░██    ░██░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██░██
░██    ░██░██    ░██ ░███████   ░██  ░██    ░██░██    ░█████████ ░███████
░███   ░██░██    ░██       ░██  ░██  ░██   ░███░██    ░██              ░██
░██░█████  ░███████  ░███████    ░████░█████░██░██     ░███████  ░███████
░██                                         ░██
░██                                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 postgres
🟩 timescaledb
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/timeseries-postgres

Time series in PostgreSQL tables, TimescaleDB hypertables or plain ones, on a database of
`@leyyo/sql-postgres`.

```ts
import { TIMESERIES_POSTGRES_CONFIG, TimeseriesPostgres } from '@leyyo/timeseries-postgres';

// TIMESERIES_POSTGRES_*, or SQL_POSTGRES_* (except the password)
const ts = TimeseriesPostgres.create().configure(TIMESERIES_POSTGRES_CONFIG).attach();

await ts.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
```

A point is a row of the table named by its measurement: the time in `time` (`timeColumn` for
another), every tag and field in the column of its name. The application creates the tables
(`SELECT create_hypertable('cpu', 'time')` for TimescaleDB). `TIMESERIES_POSTGRES_*`
(`TimeseriesPostgresConfig`) is the config of `@leyyo/sql-postgres` under its own prefix: a key that
is not set falls back to `SQL_POSTGRES_*`, except the password. When it opens (on its first call,
at bootstrap when eager) it shares an attached `SqlPostgres` with the same connection parameters
(and no `.native(...)`; `eager` is not one of them), opening it when it is not open yet, or opens
one of its own, which it closes with itself; a shared one stays its own host's. `eager: true`
(`TIMESERIES_POSTGRES_EAGER`, else `SQL_POSTGRES_EAGER`; `TIMESERIES_EAGER` wins over both) opens
it at bootstrap (see "When a connection opens" of `@leyyo/timeseries`). Queries are SQL with `$1`, on the
pool.

A batch whose points need more than 65,535 parameters (points × columns, e.g. more than 4,681 points of
14 columns) is written with several `INSERT`s. **Behaviour change (2026-12-25):** such a batch always failed
before, as `TimeseriesUnavailableError` (timeseries-t245). The `INSERT`s are no transaction: when a later
one fails, the points of the earlier ones stay, as those of earlier batches do.

A server that falls silent holds a call no longer than its limit and 5 seconds; its client leaves the
pool then (timeseries-t237).

## Transport security

The connection is the one of `@leyyo/sql-postgres` (2.0.25 or later), so its transport policy
applies when it opens (common-1660): TLS on and the certificate verified by default off loopback;
`ssl: false` off loopback is refused unless the connection has an exception,
`insecure: { reason }` or `TIMESERIES_POSTGRES_INSECURE_REASON` (else `SQL_POSTGRES_INSECURE_REASON`),
passed on to `SqlPostgres` (timeseries-t179). See "Behaviour change" in the README of
`@leyyo/sql-postgres`.

<!-- lists:start -->

## Records

`getRecord`, `setRecordIf` and `setRecord` (see `@leyyo/timeseries`; `hasRecords` is `true`) keep
their records in the table `leyyo_timeseries_records (key text PRIMARY KEY, value text NOT NULL)`
of the search path, made with `CREATE TABLE IF NOT EXISTS` before the first record (a process
making it at the same time is fine). A create is `INSERT ... ON CONFLICT DO NOTHING`, which the
primary key lets only one taker win; a change or a removal is an `UPDATE` / `DELETE` on the key and
the value expected, written when its row count is 1. The user of the connection needs the right to
create the table, or the table made beforehand.

## Environment variables

| Key                                           | Type                 | Default                                              | Secret | Aliases      |
| --------------------------------------------- | -------------------- | ---------------------------------------------------- | ------ | ------------ |
| `TIMESERIES_POSTGRES_HOST`                    | text                 | (required), else `SQL_POSTGRES_HOST`                 |        | `PGHOST`     |
| `TIMESERIES_POSTGRES_PORT`                    | integer \| undefined | (optional), else `SQL_POSTGRES_PORT`                 |        | `PGPORT`     |
| `TIMESERIES_POSTGRES_DATABASE`                | text                 | (required), else `SQL_POSTGRES_DATABASE`             |        | `PGDATABASE` |
| `TIMESERIES_POSTGRES_USER`                    | text                 | (required), else `SQL_POSTGRES_USER`                 |        | `PGUSER`     |
| `TIMESERIES_POSTGRES_PASSWORD`                | text \| undefined    | (optional)                                           | secret |              |
| `TIMESERIES_POSTGRES_POOL_MIN`                | integer \| undefined | (optional), else `SQL_POSTGRES_POOL_MIN`             |        |              |
| `TIMESERIES_POSTGRES_POOL_MAX`                | integer \| undefined | (optional), else `SQL_POSTGRES_POOL_MAX`             |        |              |
| `TIMESERIES_POSTGRES_POOL_IDLE_TIMEOUT_MS`    | integer \| undefined | (optional), else `SQL_POSTGRES_POOL_IDLE_TIMEOUT_MS` |        |              |
| `TIMESERIES_POSTGRES_POOL_ACQUIRE_TIMEOUT_MS` | integer              | `10000`, else `SQL_POSTGRES_POOL_ACQUIRE_TIMEOUT_MS` |        |              |
| `TIMESERIES_POSTGRES_CONNECT_TIMEOUT_MS`      | integer              | `10000`, else `SQL_POSTGRES_CONNECT_TIMEOUT_MS`      |        |              |
| `TIMESERIES_POSTGRES_STATEMENT_TIMEOUT_MS`    | integer              | `300000`, else `SQL_POSTGRES_STATEMENT_TIMEOUT_MS`   |        |              |
| `TIMESERIES_POSTGRES_STREAM_IDLE_TIMEOUT_MS`  | integer              | `60000`, else `SQL_POSTGRES_STREAM_IDLE_TIMEOUT_MS`  |        |              |
| `TIMESERIES_POSTGRES_SSL`                     | boolean \| undefined | (optional), else `SQL_POSTGRES_SSL`                  |        |              |
| `TIMESERIES_POSTGRES_INSECURE_REASON`         | text \| undefined    | (optional), else `SQL_POSTGRES_INSECURE_REASON`      |        |              |
| `TIMESERIES_POSTGRES_TIME_COLUMN`             | text \| undefined    | (optional), else `SQL_POSTGRES_TIME_COLUMN`          |        |              |
| `TIMESERIES_POSTGRES_MAX_BATCH_POINTS`        | integer \| undefined | (optional), else `SQL_POSTGRES_MAX_BATCH_POINTS`     |        |              |
| `TIMESERIES_POSTGRES_MAX_ROWS`                | integer \| undefined | (optional), else `SQL_POSTGRES_MAX_ROWS`             |        |              |
| `TIMESERIES_POSTGRES_TIMEOUT_MS`              | integer \| undefined | (optional), else `SQL_POSTGRES_TIMEOUT_MS`           |        |              |
| `TIMESERIES_POSTGRES_EAGER`                   | boolean \| undefined | (optional), else `SQL_POSTGRES_EAGER`                |        |              |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                     | Message                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `leyyo.timeseries.downsampling-tags`     | TimescaleDB needs the tags of a downsampled measurement by name, not 'all' |
| `leyyo.timeseries.invalid-policy`        | The retention of \<measurement> is shorter than four buckets of \<into>    |
| `leyyo.timeseries.no-downsampling`       | PostgreSQL (\<name>) has no TimescaleDB, so no continuous aggregate        |
| `leyyo.timeseries.no-retention`          | PostgreSQL (\<name>) has no TimescaleDB, so no retention policy            |
| `leyyo.timeseries.postgres.named-params` | PostgreSQL takes positional parameters ($1, $2, ...) as an array           |
| `leyyo.timeseries.retention-scope`       | TimescaleDB keeps a retention per hypertable: name the measurement         |

## Literals

The package defines no literals.

<!-- lists:end -->
