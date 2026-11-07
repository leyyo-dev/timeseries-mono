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

                                          ░██
                                          ░██
 ░████████░██    ░██ ░███████  ░███████░████████
░██    ░██░██    ░██░██    ░██░██         ░██
░██    ░██░██    ░██░█████████ ░███████   ░██
░██   ░███░██   ░███░██              ░██  ░██
 ░█████░██ ░█████░██ ░███████  ░███████    ░████
       ░██
       ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 questdb

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-quest

The QuestDB driver of `@leyyo/timeseries`: points through the HTTP API of
`@questdb/nodejs-client` (re-exported as `questdb`), queries over the PostgreSQL protocol with the
`pg` of `@leyyo/sql-postgres`.

```ts
import { QuestTimeseries } from '@leyyo/timeseries-quest';

const ticks = QuestTimeseries.create('ticks')
  .questdb({ host, user: 'admin', password, httpPort: 9000, pgPort: 8812 })
  .attach();

await ticks.write([{ measurement: 'trades', tags: { symbol: 'BTC' }, fields: { price: 1.5 } }]);
await ticks.query('SELECT * FROM trades WHERE symbol = $1', ['BTC']);
```

Tables and columns are created on the first write: tags become symbols, a `number` a double, a
`bigint` a long, the time the designated `timestamp` column. Timestamps are read back as UTC.
