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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/timeseries-mono

Time series databases of the Leyyo platform for Node.js: the time series base and its drivers. A
connection is named, set up the same way for every database, opens on its first call (at
bootstrap when eager) and closes at shutdown, and is injected into services. A driver loads its
library only when a connection opens and re-exports it from its `/sdk` entry only. Points are written with one `write` in the model of
InfluxDB's line protocol (measurement, tags, fields, time); databases that speak SQL run queries
with `query`; everything else goes through the library's own client (`native`). Errors of every
library come out as the same error classes. Each workspace versions on its own.

| Workspace | Folder                | Package                      | What it is                                                            |
| --------- | --------------------- | ---------------------------- | --------------------------------------------------------------------- |
| base      | `workspaces/base`     | `@leyyo/timeseries`          | the time series base                                                  |
| testing   | `workspaces/testing`  | `@leyyo/timeseries-testing`  | the shared driver tests, on Vitest; a dev dependency of tests only    |
| influx    | `workspaces/influx`   | `@leyyo/timeseries-influx`   | InfluxDB, on the InfluxDB 3 client                                    |
| postgres  | `workspaces/postgres` | `@leyyo/timeseries-postgres` | TimescaleDB and PostgreSQL, on `@leyyo/sql-postgres`                  |
| quest     | `workspaces/quest`    | `@leyyo/timeseries-quest`    | QuestDB, on its client and the `pg` of sql-postgres                   |
| redis     | `workspaces/redis`    | `@leyyo/timeseries-redis`    | RedisTimeSeries, on the node-redis of `@leyyo/cache-redis`            |
| mongo     | `workspaces/mongo`    | `@leyyo/timeseries-mongo`    | MongoDB time series collections, on `@leyyo/document-mongodb`         |
| victoria  | `workspaces/victoria` | `@leyyo/timeseries-victoria` | VictoriaMetrics, line protocol and PromQL over `@leyyo/http`          |
| migrate   | `workspaces/migrate`  | `@leyyo/timeseries-migrate`  | Migrations and seeds on `@leyyo/migrate`: a lease record, or one task |

## Commands

| Command                    | What it does                                                           |
| -------------------------- | ---------------------------------------------------------------------- |
| `npm run check`            | typecheck, lint, format check, knip and the tests                      |
| `npm run build`            | builds every workspace into its `dist/`                                |
| `npm test`                 | runs the tests; a server's suite runs only when its URL is set         |
| `npm run test:dist`        | runs the tests against the built `dist/` output                        |
| `npm run fix`              | formats and fixes lint problems                                        |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks |
