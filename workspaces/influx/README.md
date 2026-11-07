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

░██             ░████░██
               ░██   ░██
░██░████████░████████░██░██    ░██░██    ░██
░██░██    ░██  ░██   ░██░██    ░██ ░██  ░██
░██░██    ░██  ░██   ░██░██    ░██  ░█████
░██░██    ░██  ░██   ░██░██   ░███ ░██  ░██
░██░██    ░██  ░██   ░██ ░█████░██░██    ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 influxdb

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-influx

The InfluxDB driver of `@leyyo/timeseries`, on the InfluxDB 3 client. Applications import the
client from here (`influxdb`) and never install it themselves.

```ts
import { InfluxTimeseries } from '@leyyo/timeseries-influx';

const metrics = InfluxTimeseries.create('metrics')
  .influx({ host: 'https://influx:8181', token, database: 'metrics' }) // the client's own options
  .attach();

await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await metrics.query('SELECT * FROM cpu WHERE host = $host', { host: 'a' });
```

Points are written with the line protocol (InfluxDB 2 and 3); a `number` is a float field, a
`bigint` an integer field. Queries are SQL, or InfluxQL with `queryOptions: { type: 'influxql' }`,
over Arrow Flight (InfluxDB 3 only), with named parameters. The client needs a token even when
the server checks none.
