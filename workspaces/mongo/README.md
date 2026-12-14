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

░█████████████  ░███████ ░████████  ░████████ ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██   ░███░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░█████░██ ░███████
                                          ░██
                                    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 mongodb
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@leyyo/document-mongodb).

# @leyyo/timeseries-mongo

Time series in MongoDB's time series collections, on a store of `@leyyo/document-mongodb`.

```ts
import { TIMESERIES_MONGO_CONFIG, TimeseriesMongo } from '@leyyo/timeseries-mongo';

// TIMESERIES_MONGO_*, or DOCUMENT_MONGODB_* (except the URL and the password)
const metrics = TimeseriesMongo.create('metrics').configure(TIMESERIES_MONGO_CONFIG).attach();

await metrics.createMeasurement('cpu', { granularity: 'seconds' }); // once; opens the connection
await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await metrics.native.collection('cpu').find({ 'tags.host': 'a' }).toArray();
```

A point is a document of the collection named by its measurement: the time in `time`, the tags
in `tags` (`timeField`, `metaField` for others), every field at the top. MongoDB would create a
missing collection as a plain one, so create them with `createMeasurement` (or your own command)
first. `TIMESERIES_MONGO_*` (`TimeseriesMongoConfig`) is the config of `@leyyo/document-mongodb`
under its own prefix, falling back to `DOCUMENT_MONGODB_*` except its secrets. When it opens (on
its first call, `createMeasurement` included, at bootstrap when eager) it shares an attached
`DocumentMongodb` with the same parameters (and no `.native(...)`; `eager` is not one of them),
opening it when it is not open yet, or opens one of its own with the MongoDB client options of
`.native(...)`, which it closes with itself. `eager: true` (`TIMESERIES_MONGO_EAGER`, else
`DOCUMENT_MONGODB_EAGER`; `TIMESERIES_EAGER` wins over both) opens it at bootstrap (see "When a
connection opens" of `@leyyo/timeseries`). There
are no text queries (`hasQuery` is false); reads go through `range` (an aggregation pipeline) or
`native`, the `Db`.

<!-- lists:start -->

## Records

`getRecord`, `setRecordIf` and `setRecord` (see `@leyyo/timeseries`; `hasRecords` is `true`) keep
their records in the plain collection `leyyo_timeseries_records` of the database (`_id` the key,
`value`), created by MongoDB on the first insert. A create is `insertOne`, where the unique `_id`
lets only one taker in (a duplicate key is `false`); a change or a removal is an `updateOne` /
`deleteOne` filtered on `_id` and the value expected, written when its matched or deleted count is 1.

## Environment variables

| Key                                 | Type                 | Default                                        | Secret | Aliases |
| ----------------------------------- | -------------------- | ---------------------------------------------- | ------ | ------- |
| `TIMESERIES_MONGO_URL`              | text                 | (required)                                     | secret |         |
| `TIMESERIES_MONGO_DATABASE`         | text                 | (required), else `DOCUMENT_MONGODB_DATABASE`   |        |         |
| `TIMESERIES_MONGO_USERNAME`         | text \| undefined    | (optional), else `DOCUMENT_MONGODB_USERNAME`   |        |         |
| `TIMESERIES_MONGO_PASSWORD`         | text \| undefined    | (optional)                                     | secret |         |
| `TIMESERIES_MONGO_SCAN_LIMIT`       | integer \| undefined | (optional), else `DOCUMENT_MONGODB_SCAN_LIMIT` |        |         |
| `TIMESERIES_MONGO_TIME_FIELD`       | text \| undefined    | (optional)                                     |        |         |
| `TIMESERIES_MONGO_META_FIELD`       | text \| undefined    | (optional)                                     |        |         |
| `TIMESERIES_MONGO_MAX_BATCH_POINTS` | integer \| undefined | (optional)                                     |        |         |
| `TIMESERIES_MONGO_MAX_ROWS`         | integer \| undefined | (optional)                                     |        |         |
| `TIMESERIES_MONGO_EAGER`            | boolean \| undefined | (optional), else `DOCUMENT_MONGODB_EAGER`      |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The package defines no developer error codes.

## Literals

The package defines no literals.

<!-- lists:end -->
