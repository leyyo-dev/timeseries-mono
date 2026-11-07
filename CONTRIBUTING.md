# Contributing

Leyyo monorepo of time series databases (the leyyo `mon` rules). The base package
`@leyyo/timeseries` lives in `workspaces/base`; every driver is `@leyyo/timeseries-{role}` in
`workspaces/{role}`. The root `workspaces` field lists them in build order. The design and its
decisions are in `docs/design.md`, the later phases in `docs/todo.md`; `workspaces.md` lists the
drivers planned. The developer tools (version, commit, publish, banner) come from the global leyyo
CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/timeseries` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported from it
  (`influxdb` from `@leyyo/timeseries-influx`, `questdb` from `@leyyo/timeseries-quest`).
- A driver on a system or a library another Leyyo package already connects to builds on that
  package instead, as a peer dependency: `timeseries-postgres` works on a database of
  `@leyyo/sql-postgres`, `timeseries-quest` takes `pg` from it, `timeseries-redis` takes node-redis
  from `@leyyo/cache-redis`, `timeseries-mongo` works on a store of `@leyyo/document-mongodb`,
  and `timeseries-victoria` sends HTTP through `@leyyo/http` (`prv.6.2`).
- No package reads environment variables; the application passes the options.
- There is no `timeseries-contracts` and no `timeseries-types`.
- Inside this repository packages resolve to their source through the `@leyyo/timeseries-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Time series databases are not providers (`prv.6.1`): a driver extends `TimeseriesDatabase`, its
  setup `TimeseriesSetup`; `.attach()` adds the connection to the pool (`timeseries.get(name)`,
  `@InjectTimeseries`), and `TimeseriesHost` opens and closes them with the lifecycle.
- A driver implements `open`, `shut`, `sendPing`, `append` (one batch of points), `run` (a
  query) and `fetch` (the rows of `range`: buckets when it sets `hasNativeAggregation`, raw points
  otherwise), and maps the errors of its library to the error classes of `@leyyo/timeseries` in
  `errorClassOf`. A driver whose database runs no text queries sets `hasQuery` to `false`; the base
  refuses them.
- When the application has imported `@leyyo/app-infra`, `TimeseriesHost` registers a non-critical
  health check per connection (`timeseries-<name>`, `ping()`) and `timeseriesMetrics` measures
  `write`, `query`, `range` and `ping` in the base (`timeseries_operations_total`,
  `timeseries_operation_duration_seconds`); the package never loads it itself.
- Every package registers itself with `packageGuard` in `src/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, with hierarchical ids.
- Test runs are quiet: console output shows only for failing tests.
- `MemoryTimeseries` of `@leyyo/timeseries/testing` runs the shared suite (`timeseriesSuite`)
  always, with no server. Every driver runs it against a real server when its URL is set, and is
  skipped otherwise: `INFLUX_URL`
  (`http://:token@host:8181/database`), `TIMESCALE_URL` (`postgres://user:password@host:5432/db`),
  `QUESTDB_URL` (`http://host:9000?pgPort=8812`), `REDIS_URL` (`redis://host:6379`, Redis 8),
  `MONGO_URL` (`mongodb://host:27017/database`), `VICTORIA_URL` (`http://host:8428`, started
  with a long `-retentionPeriod`, since the suite writes points of 2026-01-01). The
  measurements of a run carry a suffix of their own, so a shared server is fine.
- A local run, in throwaway containers (use `127.0.0.1` in the URLs; `localhost` may try IPv6
  first and be slow):
  ```sh
  docker run -d --rm --name ts-influx -p 58181:8181 influxdb:3-core influxdb3 serve --node-id leyyo --object-store memory --without-auth
  docker run -d --rm --name ts-timescale -p 55433:5432 -e POSTGRES_USER=leyyo -e POSTGRES_PASSWORD=leyyo -e POSTGRES_DB=leyyo timescale/timescaledb:latest-pg17
  docker run -d --rm --name ts-quest -p 59000:9000 -p 58812:8812 questdb/questdb:latest
  docker run -d --rm --name ts-redis -p 56379:6379 redis:8-alpine
  docker run -d --rm --name ts-mongo -p 57017:27017 mongo:8
  docker run -d --rm --name ts-victoria -p 58428:8428 victoriametrics/victoria-metrics:latest -retentionPeriod=100y
  INFLUX_URL=http://127.0.0.1:58181/leyyo TIMESCALE_URL=postgres://leyyo:leyyo@127.0.0.1:55433/leyyo \
    QUESTDB_URL='http://127.0.0.1:59000?pgPort=58812' REDIS_URL=redis://127.0.0.1:56379 \
    MONGO_URL=mongodb://127.0.0.1:57017/leyyo VICTORIA_URL=http://127.0.0.1:58428 npm test
  ```

## Before committing

`npm run check` must pass. Every commit raises the version, the same in every workspace:
`leyyo commit "<message>"` raises the build number when needed. The pre-commit hook
(`leyyo guard`) refuses a commit whose version is not greater than the one in `HEAD`.
