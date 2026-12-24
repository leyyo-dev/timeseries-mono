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
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/timeseries-influx

The InfluxDB driver of `@leyyo/timeseries`, on the InfluxDB 3 client. Applications import the
client from `@leyyo/timeseries-influx/sdk` (`influxdb`) and never install it themselves.

The library is loaded when a connection opens, never when the driver is imported: importing
`@leyyo/timeseries-influx` loads no `@influxdata/influxdb3-client` (timeseries-t182). It is re-exported from the
`/sdk` entry only; an application that imported `influxdb` from `@leyyo/timeseries-influx` changes
the import (breaking):

```ts
import { influxdb } from '@leyyo/timeseries-influx/sdk'; // was: import { influxdb } from '@leyyo/timeseries-influx'
```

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

The connection opens on its first call (`write`, `query`, `range`, `ping`, a record), and the driver
loads `@influxdata/influxdb3-client` then; its config is still checked at start. `eager: true`
(`TIMESERIES_INFLUX_EAGER`, or `TIMESERIES_EAGER` for every connection) opens it at bootstrap (see
"When a connection opens" of `@leyyo/timeseries`).

## Transport security

**Behaviour change (2026-12-02, common-1660):** the connection is checked by the transport policy
of `@leyyo/core` (`transportPolicy`) at attach, or when the config is read at start. Off loopback
the `host` must be `https://` with the certificate verified, in every environment: the token goes
with every call. Before, an `http://` host went anywhere.

- An `http://` host off loopback, or `.native({ transportOptions: { rejectUnauthorized: false } })`,
  is refused with `leyyo.core.transport.refused` (timeseries-t172). On loopback
  (`http://localhost:8181`) nothing changes (timeseries-t174).
- Only when something else protects the path (a service mesh doing mTLS, a closed network), give
  the connection an exception with its reason: `.configure({ ..., insecure: { reason: 'mTLS by the mesh' } })` or `TIMESERIES_INFLUX_INSECURE_REASON`, or trust the network of the deployment
  once (`TRANSPORT_TRUSTED_HOSTS`). The reason is required in `staging` and `production`; every
  exception is warned about once and listed in the health output (`transport-exceptions`,
  timeseries-t173).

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
| `TIMESERIES_INFLUX_INSECURE_REASON`  | text \| undefined    | (optional) |        |                   |
| `TIMESERIES_INFLUX_MAX_BATCH_POINTS` | integer \| undefined | (optional) |        |                   |
| `TIMESERIES_INFLUX_MAX_ROWS`         | integer \| undefined | (optional) |        |                   |
| `TIMESERIES_INFLUX_TIMEOUT_MS`       | integer \| undefined | (optional) |        |                   |
| `TIMESERIES_INFLUX_EAGER`            | boolean \| undefined | (optional) |        |                   |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                        | Message                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| `leyyo.timeseries.influx.missing-database`  | An InfluxDB connection needs a database                                   |
| `leyyo.timeseries.influx.no-transport`      | The InfluxDB 3 client has no HTTP transport to send the configure call on |
| `leyyo.timeseries.influx.positional-params` | InfluxDB takes named parameters ($name) as an object                      |
| `leyyo.timeseries.invalid-policy`           | InfluxDB keeps a retention in whole seconds                               |
| `leyyo.timeseries.not-open`                 | The InfluxDB 3 client is loaded when a connection opens                   |
| `leyyo.timeseries.retention-scope`          | InfluxDB keeps one retention for a whole database, not per measurement    |

## Literals

The package defines no literals.

<!-- lists:end -->
