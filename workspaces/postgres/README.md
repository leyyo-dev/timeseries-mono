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
░████████  ░███████  ░███████░████████░████████░██░████░███████  ░███████
░██    ░██░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██░██
░██    ░██░██    ░██ ░███████   ░██  ░██    ░██░██    ░█████████ ░███████
░███   ░██░██    ░██       ░██  ░██  ░██   ░███░██    ░██              ░██
░██░█████  ░███████  ░███████    ░████░█████░██░██     ░███████  ░███████
░██                                         ░██
░██                                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 postgres
🟩 timescaledb

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-postgres

Time series in PostgreSQL tables, TimescaleDB hypertables or plain ones, on a database of
`@leyyo/sql-postgres`.

```ts
import { PostgresDatabase } from '@leyyo/sql-postgres';
import { PostgresTimeseries } from '@leyyo/timeseries-postgres';

PostgresDatabase.create('main').sql({ host, database, user, password }).attach();
const ts = PostgresTimeseries.create('ts').database('main').attach();

await ts.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
```

A point is a row of the table named by its measurement: the time in `time` (`.postgres({
timeColumn })` for another), every tag and field in the column of its name. The application
creates the tables (`SELECT create_hypertable('cpu', 'time')` for TimescaleDB). `.database(...)`
takes the name in `sqls`, a DI token or the database; `default` when left out. Queries are SQL with
`$1`, on the database's pool, which stays open when this connection closes.
