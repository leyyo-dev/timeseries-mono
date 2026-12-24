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

          ░██            ░██                    ░██
                         ░██
░██    ░██░██ ░███████░████████░███████ ░██░████░██ ░██████
░██    ░██░██░██    ░██  ░██  ░██    ░██░███    ░██      ░██
 ░██  ░██ ░██░██         ░██  ░██    ░██░██     ░██ ░███████
  ░██░██  ░██░██    ░██  ░██  ░██    ░██░██     ░██░██   ░██
   ░███   ░██ ░███████    ░████░███████ ░██     ░██ ░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 victoriametrics
🟩 prometheus
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/timeseries-victoria

The VictoriaMetrics driver of `@leyyo/timeseries`, over its HTTP API through the `HttpClient` of
`@leyyo/http`. The application attaches an http-client provider (`@leyyo/http-axios`).

```ts
import { AxiosProvider } from '@leyyo/http-axios';
import { TIMESERIES_VICTORIA_CONFIG, TimeseriesVictoria } from '@leyyo/timeseries-victoria';

AxiosProvider.create().attach();
TimeseriesVictoria.configure(TIMESERIES_VICTORIA_CONFIG); // TIMESERIES_VICTORIA_*
const vm = TimeseriesVictoria.create('metrics').configure({ url: 'https://vm:8428' }).attach();

await vm.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await vm.query('avg by (host) (cpu_usage)'); // instant, at now
await vm.query('rate(cpu_usage[5m])', { start, end, step: '1m' }); // range
```

Points go in the InfluxDB line protocol (`POST /write`): a field becomes the metric
`{measurement}_{field}` (`cpu_usage`), the tags its labels. Only numbers are stored; a `boolean` is
`1` or `0`, a string is refused. A line break in the measurement, a tag name, a tag value or a
field name is the developer error `leyyo.timeseries.victoria.line-break` (VictoriaMetrics splits
the body at every line break, before escapes). Queries are PromQL / MetricsQL; the parameters are the query
arguments of the API (`time`, or `start`, `end`, `step` for a range), a `Date` as seconds; the rows
are the series of the answer (`VictoriaSeries`). This is for data the application writes and
reads; the application's own metrics are the business of `@leyyo/app-infra`.

`range` with `aggregate` runs in VictoriaMetrics, so `maxRows` counts buckets, not raw points
(timeseries-t211, timeseries-t214): `avg`, `min`, `max`, `sum` and `count` are MetricsQL rollups
(`sum_over_time`, `count_over_time`, ...) merged over the series of a `groupBy` group (`avg` is
the group's sum over its count). A rollup at `t` covers `(t - window, t]`, so the epoch bucket
`[b, b + everyMs)` is read at `b + everyMs` with `offset 1ms`: the full buckets come from
`query_range` (`step` = `everyMs`, in parts of 30000 points, VictoriaMetrics' limit per series,
with `latency_offset=1ms` so the buckets of the last 30 seconds are not filled with the value
before), a bucket cut by `from` or `to` from an instant query over its own part. `first` and
`last` read the raw points and bucket them in the process; there `maxRows` counts the raw
points.
A written point is not readable at once: VictoriaMetrics keeps fresh samples in memory buffers
that queries do not see "for up to a few seconds" (its "Query latency" documentation), and
`write` returns when the server took the points, not when they are searchable. Measured on
v1.155.0: a new series showed 3 to 11 seconds after its write, and a selector asked before that
kept its empty answer for about 10 seconds more, while another selector of the same series
already found it. So never read back what was just written to decide something; a range of the
past is whole only some seconds after its last write. The driver does not flush: the server's
`/internal/force_flush` is for tests and debugging (VictoriaMetrics advises against it in
production, it slows ingestion). A test calls it through the client before it reads,
`await db.native.get('internal/force_flush')`, which also drops the kept empty answers.
`-search.latencyOffset` (30 s) is another matter: it hides points whose time is close to now.

It keeps no records (`hasPlainRecords` is `false`): `getRecord` and `setRecord` are the developer
error `leyyo.timeseries.no-records`.

The connection opens on its first call (`write`, `query`, `range`, `ping`); its config is still
checked at start. `eager: true` (`TIMESERIES_VICTORIA_EAGER`, or `TIMESERIES_EAGER` for every
connection) opens it at bootstrap (see "When a connection opens" of `@leyyo/timeseries`).

## Transport security

**Behaviour change (2026-12-02, common-1660):** the calls go through `HttpClient` of
`@leyyo/http`, which reports its address to the transport policy of `@leyyo/core` when the
connection opens (at bootstrap with `eager`, else on the first call): off loopback the `url` must
be `https://` in every environment, else the open fails with `leyyo.core.transport.refused`
(timeseries-t178). On loopback (`http://localhost:8428`) nothing changes. Only when something
else protects the path (a service mesh doing mTLS, a closed network), give the connection an
exception with its reason: `.configure({ ..., insecure: { reason: 'mTLS by the mesh' } })` or
`TIMESERIES_VICTORIA_INSECURE_REASON`, or trust the network of the deployment once
(`TRANSPORT_TRUSTED_HOSTS`). The reason is required in `staging` and `production`; every
exception is listed in the health output (`transport-exceptions`).

<!-- lists:start -->

## Environment variables

| Key                                    | Type                 | Default    | Secret | Aliases |
| -------------------------------------- | -------------------- | ---------- | ------ | ------- |
| `TIMESERIES_VICTORIA_URL`              | text                 | (required) |        |         |
| `TIMESERIES_VICTORIA_TIMEOUT_MS`       | integer \| undefined | (optional) |        |         |
| `TIMESERIES_VICTORIA_USER`             | text \| undefined    | (optional) |        |         |
| `TIMESERIES_VICTORIA_PASSWORD`         | text \| undefined    | (optional) | secret |         |
| `TIMESERIES_VICTORIA_TOKEN`            | text \| undefined    | (optional) | secret |         |
| `TIMESERIES_VICTORIA_INSECURE_REASON`  | text \| undefined    | (optional) |        |         |
| `TIMESERIES_VICTORIA_MAX_BATCH_POINTS` | integer \| undefined | (optional) |        |         |
| `TIMESERIES_VICTORIA_MAX_ROWS`         | integer \| undefined | (optional) |        |         |
| `TIMESERIES_VICTORIA_EAGER`            | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes. The statuses of the API map as the base's design says: 429
and 503 (VictoriaMetrics busy, its concurrency or queue limits) `TimeseriesQuotaError`, 408 and 504
`TimeseriesTimeoutError`, 500, 502 and any other `TimeseriesDatabaseError`; only a connection that
cannot be made is `TimeseriesUnavailableError`, so a busy or slow server never marks an optional
connection down (timeseries-t147, timeseries-t70).

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                          | Message                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `leyyo.timeseries.victoria.line-break`        | A point for VictoriaMetrics has a line break in its measurement, a tag or a field name |
| `leyyo.timeseries.victoria.not-a-number`      | VictoriaMetrics stores only numbers; the string field \<field> cannot be written       |
| `leyyo.timeseries.victoria.positional-params` | VictoriaMetrics takes the query arguments (time, start, end, step) as an object        |

## Literals

The package defines no literals.

<!-- lists:end -->
