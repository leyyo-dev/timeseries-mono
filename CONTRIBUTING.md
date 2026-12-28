# Contributing

Leyyo monorepo of time series databases (the leyyo `mon` rules). The base package
`@leyyo/timeseries` lives in `workspaces/base`; every driver is `@leyyo/timeseries-{role}` in
`workspaces/{role}`. The root `workspaces` field lists them in build order. The design and its
decisions are in `docs/design.md`, the later phases in `docs/todo.md` of leyyo/common-mono; `workspaces.md` lists the
drivers planned. The developer tools (version, commit, publish, banner) come from the global leyyo
CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/timeseries` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only, loaded with `await import(...)` when
  a connection opens (types with `import type`), and re-exported only from its `/sdk` entry
  (`influxdb` from `@leyyo/timeseries-influx/sdk`, `questdb` from `@leyyo/timeseries-quest/sdk`),
  so importing a driver loads no library (`dsr.3.8`).
- A driver on a system or a library another Leyyo package already connects to builds on that
  package instead, as a peer dependency: `timeseries-postgres` works on a database of
  `@leyyo/sql-postgres`, `timeseries-quest` takes `pg` from its `/sdk` entry (with
  `await import(...)` when the connection opens), `timeseries-redis` takes node-redis from
  `@leyyo/cache-redis`, `timeseries-mongo` works on a store of `@leyyo/document-mongodb`, and
  `timeseries-victoria` sends HTTP through `@leyyo/http` (`prv.6.2`).
- No package reads environment variables; the application passes the options.
- The fields of a config class that say where and as whom a driver connects (hosts, ports, URLs,
  databases, credentials, TLS, the time and meta fields of the collection or table; MongoDB,
  PostgreSQL and Redis inherit theirs from the document, SQL and cache drivers) are `@Sealed()`
  (`dsr.9.1`): they never change while running; only the batch size and timeouts stay open. Each
  driver's test checks them.
- There is no `timeseries-contracts` and no `timeseries-types`.
- Inside this repository packages resolve to their source through the `@leyyo/timeseries-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Time series databases are not providers (`prv.6.1`): a driver extends `TimeseriesBase`, its
  setup `TimeseriesSetup`; `.attach()` adds the connection to the pool (`timeseries.get(name)`,
  `@InjectTimeseries`), and `TimeseriesHost` reads every config at bootstrap and registers the
  connections with `connections` of `@leyyo/core`: a time series database is `outbound`
  (`static direction`), so a connection opens on its first call (`ensureOpen` in the base), at
  bootstrap only when eager (`eager`, `TIMESERIES_{DRIVER}_EAGER`, `TIMESERIES_EAGER`, which wins;
  the memory database is eager by default, `static defaultEager`). The forks read their root's
  `_EAGER` key through the fallback (`SQL_POSTGRES_EAGER`, `CACHE_REDIS_EAGER`,
  `DOCUMENT_MONGODB_EAGER`). Tests that need an open at bootstrap (the contract suite) configure
  `eager: true`.
- A driver implements `open`, `shut`, `sendPing`, `append` (one batch of points), `run` (a
  query) and `fetch` (the rows of `range`: buckets when it sets `hasNativeAggregation`, raw points
  otherwise), and maps the errors of its library to the error classes of `@leyyo/timeseries` in
  `errorClassOf`. A driver whose database runs no text queries sets `hasQuery` to `false`; the base
  refuses them.
- `TimeseriesHost` registers a non-critical health check per connection (`timeseries-<name>`,
  `ping()`) with `healthChecks` of `@leyyo/core`, and `timeseriesMetrics` measures `write`,
  `query`, `range`, `ping`, `retention` and `downsampling` in the base (`timeseries_operations_total`,
  `timeseries_operation_duration_seconds`), created through `metricFactory` of `@leyyo/core` at
  their first use. `@leyyo/app-infra` plugs into both when the application imports it; the
  package never depends on it or loads it. Tests read them from `testTool.infra()` of
  `@leyyo/core/testing`.
- Hooks (`docs/hooks.md` of leyyo/common-mono): `timeseries.hook(...)` attaches a `TimeseriesHook`
  (`SourceHook` of `@leyyo/core`) or a transport to `timeseriesHooks` (`src/hooks.ts`, not exported).
  `TimeseriesBase.connect()` calls `sourceHookTool.opened(...)` after a successful open and `close()`
  calls `sourceHookTool.closed(...)`, so every driver and the memory implementation report;
  `timeseries.$testReset()` forgets the hooks too.
- A connection's own hooks: `TimeseriesSetup.hook(...)` (the one setup method that may repeat)
  collects into a `HookSet` of that connection, which reaches the base like the library of
  `.native(...)` (the factory's and the driver constructor's last parameter `hooks`); the base
  passes it as `own` to `sourceHookTool.opened(...)` / `closed(...)`. The pool's `hook(...)` takes
  `HookAddOptions` (`override`). A root a driver builds itself through another repo's setup
  (postgres on `@leyyo/sql-postgres`, mongo on `@leyyo/document-mongodb`, redis on
  `@leyyo/cache-redis`) does not get the connection's own hooks.
  A driver built on another repo's driver passes the root's area to `shareOf(own, attached, area)`
  (`sql` for postgres, `document` for mongo, `cache` for redis); the shared connection goes out as `sharedWith`.
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`.
- Error texts live in `src/assets/i18n/en.json` (the leyyo `txt` rule); a test checks them.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[timeseries-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Test runs are quiet: console output shows only for failing tests.
- The shared test helpers come from the registry: `guardSuite` of `@leyyo/test/vitest` is every
  package's `guard.test.ts`; `dataSourceContractSuite` tests the contract of the area (pool, setup,
  host, attach guard, optional connections, closed and dropped connections, health checks, hooks, metrics) through the fake driver of the base
  (`contract.test.ts`); `testTool` of `@leyyo/core/testing` gives the config sources, the error
  and rejection readers, `flush`, the recording transport and the server keys (`envOf`).
- `TimeseriesMemory` of `@leyyo/timeseries/testing` runs the shared suite (`timeseriesSuite` of `@leyyo/timeseries-testing`)
  always, with no server. Every driver runs it against a real server when its own keys are set
  (`dsr.7.1`), and is skipped otherwise; the measurements of a run carry a suffix of their own, so
  a shared server is fine:

  | Variable                                                                                     | Local container                    |
  | -------------------------------------------------------------------------------------------- | ---------------------------------- |
  | `TIMESERIES_INFLUX_HOST`, `_DATABASE`, `_TOKEN`                                              | `ly-influxdb`                      |
  | `TIMESERIES_POSTGRES_*` (or `SQL_POSTGRES_*`)                                                | `ly-timescale` or `ly-postgres`    |
  | `TIMESERIES_QUEST_HOST`, `_HTTP_PORT`, `_PG_PORT`, `_USER`, `_PASSWORD`                      | `ly-questdb`                       |
  | `TIMESERIES_REDIS_URL` (Redis 8)                                                             | `ly-redis`                         |
  | `CACHE_REDIS_CLUSTER_URL`, `CACHE_REDIS_PROXY_URL` (the Redis driver refuses them)           | `ly-redis-cluster`, `ly-twemproxy` |
  | `TIMESERIES_MONGO_URL`, `_DATABASE`                                                          | `ly-mongo`                         |
  | `TIMESERIES_VICTORIA_URL` (a long `-retentionPeriod`: the suite writes points of 2026-01-01) | `ly-victoria-metrics`              |

  Their values are in the "Env" blocks of the leyyo catalog (`test-containers/README.md` of
  leyyo/docker-compose).

- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each package it changes and leaves the others as they are. Stage the files (`git add`), then `leyyo commit "<message>"` raises the build number of the changed packages when needed (`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook (`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the version of a package that did not change.
