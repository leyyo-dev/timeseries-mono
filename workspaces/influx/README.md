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
import { TIMESERIES_INFLUX_CONFIG, TimeseriesInflux } from '@leyyo/timeseries-influx';

TimeseriesInflux.configure(TIMESERIES_INFLUX_CONFIG); // TIMESERIES_INFLUX_*
const metrics = TimeseriesInflux.create('metrics')
  .configure({ host: 'https://influx:8181', token, database: 'metrics' })
  .native({ timeout: 10_000 }) // the client's other options
  .attach();

await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await metrics.query('SELECT * FROM cpu WHERE host = $host', { host: 'a' });
```

Points are written with the line protocol (InfluxDB 2 and 3); a `number` is a float field, a
`bigint` an integer field. Queries are SQL, or InfluxQL with `queryOptions: { type: 'influxql' }`,
over Arrow Flight (InfluxDB 3 only), with named parameters. The client needs a token even when
the server checks none.

<!-- lists:start -->

## Records

`getRecord` and `setRecord` (see `@leyyo/timeseries`) keep plain records: `hasPlainRecords` is
`true`, `hasRecords` `false`, so `setRecordIf` is the developer error `leyyo.timeseries.no-records`.
InfluxDB has no conditional write; a record is written by one process only (a task of a deploy
job). The records live in a database of their own, `leyyo_timeseries_records`, which InfluxDB 3
Core creates on the first write with no retention period (the application's database may have
one): measurement `leyyo_record`, tag `key`, string field `value`, stamped now. `getRecord` reads
the newest value of the key with SQL on that database; none is read while it does not exist yet.
The token needs write and query rights on that database too.

## Environment variables

| Key                                  | Type                 | Default    | Secret | Aliases           |
| ------------------------------------ | -------------------- | ---------- | ------ | ----------------- |
| `TIMESERIES_INFLUX_HOST`             | text                 | (required) |        | `INFLUX_HOST`     |
| `TIMESERIES_INFLUX_DATABASE`         | text                 | (required) |        | `INFLUX_DATABASE` |
| `TIMESERIES_INFLUX_TOKEN`            | text \| undefined    | (optional) | secret |                   |
| `TIMESERIES_INFLUX_MAX_BATCH_POINTS` | integer \| undefined | (optional) |        |                   |
| `TIMESERIES_INFLUX_MAX_ROWS`         | integer \| undefined | (optional) |        |                   |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                        | Message                                              |
| ------------------------------------------- | ---------------------------------------------------- |
| `leyyo.timeseries.influx.missing-database`  | An InfluxDB connection needs a database              |
| `leyyo.timeseries.influx.positional-params` | InfluxDB takes named parameters ($name) as an object |

## Literals

The package defines no literals.

<!-- lists:end -->
