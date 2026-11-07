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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries

The time series base of the Leyyo platform for Node.js. A driver (`@leyyo/timeseries-influx`,
`@leyyo/timeseries-postgres`, ...) creates a named connection; this package gives every connection
the same setup, the same `write` and `query`, the same errors, and puts them into the lifecycle
and DI.

```ts
import { Injectable } from '@leyyo/core';
import { InjectTimeseries, type TimeseriesDatabase } from '@leyyo/timeseries';
import { InfluxTimeseries } from '@leyyo/timeseries-influx';

InfluxTimeseries.create('metrics').influx({ host, token, database: 'metrics' }).attach();

@Injectable()
class MetricService {
  @InjectTimeseries('metrics') accessor metrics!: TimeseriesDatabase;

  async record(host: string, usage: number): Promise<void> {
    await this.metrics.write([{ measurement: 'cpu', tags: { host }, fields: { usage } }]);
  }
}
```

| Member                                                                  | What it does                                                                                                                |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `write(points)`                                                         | points (measurement, tags, fields, time), in batches                                                                        |
| `range({ measurement, field, from, to, where?, groupBy?, aggregate? })` | the same read on every driver: raw points or epoch buckets (avg, min, max, sum, count, first, last), one series per groupBy |
| `query(text, params?)`                                                  | a query in the database's language, where `hasQuery` is true                                                                |
| `native`                                                                | the library's client, for everything else                                                                                   |
| `ping()`                                                                | the health check (`timeseries-<name>` with `@leyyo/app-infra`)                                                              |
| `mapError(e, op?)`                                                      | turns an error of `native` into the classes below                                                                           |
| `timeseries.get(name?)`, `timeseries.get(Class, name?)`                 | the connection of a name, typed by its class                                                                                |

Errors: `TimeseriesUnavailableError` and `TimeseriesAuthenticationError` (503),
`TimeseriesQuotaError` (429), `TimeseriesQueryError` and `TimeseriesDatabaseError`. The original
error is the cause.

`@leyyo/timeseries/testing` has `MemoryTimeseries`, a database in memory for tests of code that
writes points (reads with `native.select({ measurement, tags, from, to })`), and
`timeseriesSuite`, the tests every driver passes.
