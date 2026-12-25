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
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/timeseries-quest

The QuestDB driver of `@leyyo/timeseries`: points through the HTTP API of
`@questdb/nodejs-client` (re-exported as `questdb` from `@leyyo/timeseries-quest/sdk`), queries
over the PostgreSQL protocol with the `pg` of `@leyyo/sql-postgres`. `pg` comes from
`@leyyo/sql-postgres/sdk`; both libraries are loaded when the connection opens, not when the
package is imported.

The QuestDB client is re-exported from the `/sdk` entry only; an application that imported
`questdb` from `@leyyo/timeseries-quest` changes the import (breaking):

```ts
import { questdb } from '@leyyo/timeseries-quest/sdk'; // was: import { questdb } from '@leyyo/timeseries-quest'
```

```ts
import { TIMESERIES_QUEST_CONFIG, TimeseriesQuest } from '@leyyo/timeseries-quest';

TimeseriesQuest.configure(TIMESERIES_QUEST_CONFIG); // TIMESERIES_QUEST_*
const ticks = TimeseriesQuest.create('ticks')
  .configure({ host, user: 'admin', password, httpPort: 9000, pgPort: 8812 })
  .native({ sender: { request_timeout: 10_000 } })
  .attach();
// QuestDB only speaks the PostgreSQL protocol: its config is its own, with no fallback (dsr.5.7).

await ticks.write([{ measurement: 'trades', tags: { symbol: 'BTC' }, fields: { price: 1.5 } }]);
await ticks.query('SELECT * FROM trades WHERE symbol = $1', ['BTC']);
```

Tables and columns are created on the first write: tags become symbols, a `number` a double, a
`bigint` a long, the time the designated `timestamp` column. Timestamps are read back as UTC.

The connection opens on its first call (`write`, `query`, `range`, `ping`, a record), and the driver
loads `@questdb/nodejs-client` and `pg` then; its config is still checked at start. `eager: true`
(`TIMESERIES_QUEST_EAGER`, or `TIMESERIES_EAGER` for every connection) opens it at bootstrap (see
"When a connection opens" of `@leyyo/timeseries`).

**Behaviour change (2026-12-24):** points are written over the HTTP port and queries run over
PGWire, so `connect` and `ping` look at both: a closed HTTP port is `TimeseriesUnavailableError`
and takes the connection down until it answers (timeseries-t234). A write to a closed port is given
up half a second after the sender's `retry_timeout` (10 seconds, or that of `.native({ sender })`)
with `TimeseriesUnavailableError`, and those behind it fail at once (timeseries-t235); before, each
waited for `timeoutMs` (5 minutes) and ended as `TimeseriesTimeoutError`, while `ping` stayed green.
An application that only reads needs the HTTP port open too.

**Behaviour change (2026-12-25):** writes run one after the other; at most `maxWaitingPoints` points
(`TIMESERIES_QUEST_MAX_WAITING_POINTS`, 100000 when missing) wait for the writes before them, and a
write that would go over it fails at once with `TimeseriesQuotaError` (reason `too-many-waiting`,
with `waitingPoints` and `maxWaitingPoints`); one write alone may always wait. A write is
refused before its first batch or not at all, so a refused one wrote nothing and may be written again
(timeseries-t253). A burst of many small
writes is not refused (timeseries-t250). A batch whose caller got its
timeout while it waited is not sent any more, so an outage neither fills the memory nor writes points
later that were reported as failed (timeseries-t244).

## Transport security

**Behaviour change (2026-12-02, common-1660):** TLS is on by default off loopback for both
connections (the PostgreSQL protocol and the sender's HTTP API), with the server's certificate
verified, in every environment, through the transport policy of `@leyyo/core`
(`transportPolicy`), checked at attach or when the config is read at start. Before, both were
plain unless `ssl` was set.

- Without `ssl` (`TIMESERIES_QUEST_SSL`), a host off loopback gets TLS on both (`https::` for the
  sender, `ssl: true` or the `pg.ssl` of `.native(...)` for the pool); on loopback nothing changes
  (timeseries-t177).
- `ssl: false`, `.native({ pg: { ssl: { rejectUnauthorized: false } } })` or
  `.native({ sender: { tls_verify: 'unsafe_off' } })` off loopback is refused with
  `leyyo.core.transport.refused` (timeseries-t175). A server signed by a private CA is verified
  against it: `.native({ pg: { ssl: { ca } }, sender: { tls_ca: '/path/ca.pem' } })`.
- Only when something else protects the path (a service mesh doing mTLS, a closed network), give
  the connection an exception with its reason: `.configure({ ..., ssl: false, insecure: { reason: 'mTLS by the mesh' } })` or `TIMESERIES_QUEST_INSECURE_REASON`, or trust the network of the
  deployment once (`TRANSPORT_TRUSTED_HOSTS`). The reason is required in `staging` and
  `production`; every exception is warned about once and listed in the health output
  (`transport-exceptions`, timeseries-t176).

<!-- lists:start -->

## Records

`getRecord` and `setRecord` (see `@leyyo/timeseries`) keep plain records: `hasPlainRecords` is
`true`, `hasRecords` `false`, so `setRecordIf` is the developer error `leyyo.timeseries.no-records`.
QuestDB has no unique key nor a conditional write; a record is written by one process only (a task
of a deploy job). The records are rows of the table
`leyyo_timeseries_records (key SYMBOL, value VARCHAR, ts TIMESTAMP) TIMESTAMP(ts) PARTITION BY NONE BYPASS WAL`,
made before the first record: no TTL, so they outlive the retention of the measurements, and no
WAL, so a read right after a write sees it. `setRecord` appends a row stamped with the server's
time (`systimestamp()`); `getRecord` reads the newest row of the key (`LATEST ON ts PARTITION BY key`).

## Environment variables

| Key                                   | Type                 | Default    | Secret | Aliases |
| ------------------------------------- | -------------------- | ---------- | ------ | ------- |
| `TIMESERIES_QUEST_HOST`               | text                 | (required) |        |         |
| `TIMESERIES_QUEST_HTTP_PORT`          | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_PG_PORT`            | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_USER`               | text \| undefined    | (optional) |        |         |
| `TIMESERIES_QUEST_PASSWORD`           | text \| undefined    | (optional) | secret |         |
| `TIMESERIES_QUEST_SSL`                | boolean \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_INSECURE_REASON`    | text \| undefined    | (optional) |        |         |
| `TIMESERIES_QUEST_MAX_BATCH_POINTS`   | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_MAX_WAITING_POINTS` | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_MAX_ROWS`           | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_TIMEOUT_MS`         | integer \| undefined | (optional) |        |         |
| `TIMESERIES_QUEST_EAGER`              | boolean \| undefined | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                  | Message                                                                |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `leyyo.timeseries.downsampling-tags`  | QuestDB needs the tags of a downsampled measurement by name, not 'all' |
| `leyyo.timeseries.invalid-policy`     | QuestDB keeps a TTL in whole hours                                     |
| `leyyo.timeseries.quest.named-params` | QuestDB takes positional parameters ($1, $2, ...) as an array          |
| `leyyo.timeseries.retention-scope`    | QuestDB keeps a retention (TTL) per table: name the measurement        |

## Literals

The package defines no literals.

<!-- lists:end -->
