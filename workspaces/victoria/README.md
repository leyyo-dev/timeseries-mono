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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-victoria

The VictoriaMetrics driver of `@leyyo/timeseries`, over its HTTP API through the `HttpClient` of
`@leyyo/http`. The application attaches an http-client provider (`@leyyo/http-axios`).

```ts
import { AxiosProvider } from '@leyyo/http-axios';
import { VictoriaTimeseries } from '@leyyo/timeseries-victoria';

AxiosProvider.create().attach();
const vm = VictoriaTimeseries.create('metrics').victoria({ url: 'http://vm:8428' }).attach();

await vm.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await vm.query('avg by (host) (cpu_usage)'); // instant, at now
await vm.query('rate(cpu_usage[5m])', { start, end, step: '1m' }); // range
```

Points go in the InfluxDB line protocol (`POST /write`): a field becomes the metric
`{measurement}_{field}` (`cpu_usage`), the tags its labels. Only numbers are stored; a `boolean` is
`1` or `0`, a string is refused. Queries are PromQL / MetricsQL; the parameters are the query
arguments of the API (`time`, or `start`, `end`, `step` for a range), a `Date` as seconds; the rows
are the series of the answer (`VictoriaSeries`). This is for data the application writes and
reads; the application's own metrics are the business of `@leyyo/app-infra`.
