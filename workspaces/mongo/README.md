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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-mongo

Time series in MongoDB's time series collections, on a store of `@leyyo/document-mongodb`.

```ts
import { MongoStore } from '@leyyo/document-mongodb';
import { MongoTimeseries } from '@leyyo/timeseries-mongo';

MongoStore.create('main').mongo({ url, database: 'app' }).attach();
const metrics = MongoTimeseries.create('metrics').store('main').attach();

await metrics.createMeasurement('cpu', { granularity: 'seconds' }); // once, at startup
await metrics.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await metrics.native.collection('cpu').find({ 'tags.host': 'a' }).toArray();
```

A point is a document of the collection named by its measurement: the time in `time`, the tags
in `tags` (`.mongo({ timeField, metaField })` for others), every field at the top. MongoDB would
create a missing collection as a plain one, so create them with `createMeasurement` (or your own
command) first. `.store(...)` takes the name in `documents`, a DI token or the store; `default`
when left out. There are no text queries (`hasQuery` is false); reads go through `range` (an
aggregation pipeline) or `native`, the `Db`. The store stays open when this connection closes.
