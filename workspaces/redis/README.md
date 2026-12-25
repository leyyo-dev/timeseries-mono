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

                        ░██░██
                        ░██
░██░████░███████  ░████████░██ ░███████
░███   ░██    ░██░██    ░██░██░██
░██    ░█████████░██    ░██░██ ░███████
░██    ░██       ░██   ░███░██       ░██
░██     ░███████  ░█████░██░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 database
🟩 redis
🟩 redistimeseries
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (@leyyo/cache-redis).

# @leyyo/timeseries-redis

Time series in Redis (RedisTimeSeries, built into Redis 8), on the node-redis of
`@leyyo/cache-redis`.

```ts
import { TIMESERIES_REDIS_CONFIG, TimeseriesRedis } from '@leyyo/timeseries-redis';

// TIMESERIES_REDIS_*, or CACHE_REDIS_* (except the secret URL); when it opens (its first call), an
// attached CacheRedis with the same url and prefix is shared, else it opens one of its own
const live = TimeseriesRedis.create('live').configure(TIMESERIES_REDIS_CONFIG).attach();
await live.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await live.native.ts.mRange('-', '+', '__measurement=cpu');
```

Every field is a series of its own: the key `{measurement}:{field}:{tag}={value}...` (tags in name
order; `\`, `:` and `=` in a part escaped with `\`, so two series never share a key, timeseries-t132), with the tags, `__measurement` and `__field` as labels. Only numbers are stored; a
`boolean` is `1` or `0`, a string is refused. There are no text queries (`hasQuery` is false); reads go through `range` (`TS.MRANGE`) or
`native`. The filter of `range` cannot hold every value: a measurement, a field or a `where` value
that is empty or holds `= ! ( ) , " ' \`, white space or a control character is the developer error
`leyyo.timeseries.redis.filter-value`, before anything is sent.
Use a Redis that keeps its data, never the cache's Redis.

It runs on one Redis server only: `TS.MRANGE` does not span the shards of a Redis
Cluster, and a proxy (Twemproxy) does not pass it. A shared cache connection set up with
`.cluster()` or `.proxy()`, or a server that answers as a cluster or a proxy, is the developer
error `leyyo.cache.redis.not-single-server` of `@leyyo/cache-redis` when the connection opens. Its own connection is set up with `.singleServer(...)` of `@leyyo/cache-redis`, which asks the server before it opens, so a proxy that refuses node-redis's handshake fails at once instead of reconnecting forever; a shared cache connection set up as one server asks its own server the same way (`leyyo.cache.redis.wrong-topology`).

**Redis Sentinel is not supported.** The driver runs on node-redis, through `@leyyo/cache-redis`,
which does not follow a failover: a connection to the primary stays on the old server when the
sentinels promote another one. A `CacheIoredis`, which follows one, cannot be shared here: the driver
uses the `ts` commands of node-redis. Earlier versions of this README named Sentinel as supported; it never was
(decided by proposal, 2026-12-24).

The connection opens on its first call (`write`, `range`, `ping`, a record); its config is still
checked at start. A shared `CacheRedis` that is not open yet opens with it. `eager: true`
(`TIMESERIES_REDIS_EAGER`, else `CACHE_REDIS_EAGER`; `TIMESERIES_EAGER` wins over both) opens it at
bootstrap (see "When a connection opens" of `@leyyo/timeseries`); `eager` is not a parameter of the
sharing.

**Behaviour change (2026-12-25):** a call waits 30 seconds by default (`timeoutMs`), not 5 minutes, and
one without an answer makes the connection check itself with a ping: when that gets none either
(`commandTimeoutMs`, 2 seconds, now read by a connection of its own) the client is replaced, so the next
call works again after a server froze or a firewall dropped the connection (timeseries-t242). Give
`timeoutMs` where one read takes longer. A write that failed this way may still be applied when the
server comes back.

The buckets of many series over a long time are read in rounds of series and merged as they come, so
a read holds at most about ten times `maxRows` buckets (timeseries-t243).

<!-- lists:start -->

## Records

`getRecord`, `setRecordIf` and `setRecord` (see `@leyyo/timeseries`; `hasRecords` is `true`) keep
their records as plain string keys under the prefix of the connection,
`{prefix}:leyyo_timeseries_records:{key}`, apart from the series (which carry no prefix). A create
is `SET NX`, which only one taker wins; a change or a removal is one Lua script (`EVAL`) that
compares and writes or deletes, which Redis runs with no other command in between. The keys have no
TTL; Redis keeps them only as long as its own persistence does.

## Environment variables

| Key                                   | Type                 | Default                                         | Secret | Aliases |
| ------------------------------------- | -------------------- | ----------------------------------------------- | ------ | ------- |
| `TIMESERIES_REDIS_URL`                | text                 | (required)                                      | secret |         |
| `TIMESERIES_REDIS_PREFIX`             | text \| undefined    | (optional), else `CACHE_REDIS_PREFIX`           |        |         |
| `TIMESERIES_REDIS_COMMAND_TIMEOUT_MS` | integer              | `2000`, else `CACHE_REDIS_COMMAND_TIMEOUT_MS`   |        |         |
| `TIMESERIES_REDIS_INSECURE_REASON`    | text \| undefined    | (optional), else `CACHE_REDIS_INSECURE_REASON`  |        |         |
| `TIMESERIES_REDIS_MAX_BATCH_POINTS`   | integer \| undefined | (optional), else `CACHE_REDIS_MAX_BATCH_POINTS` |        |         |
| `TIMESERIES_REDIS_MAX_ROWS`           | integer \| undefined | (optional), else `CACHE_REDIS_MAX_ROWS`         |        |         |
| `TIMESERIES_REDIS_TIMEOUT_MS`         | integer \| undefined | (optional), else `CACHE_REDIS_TIMEOUT_MS`       |        |         |
| `TIMESERIES_REDIS_EAGER`              | boolean \| undefined | (optional), else `CACHE_REDIS_EAGER`            |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                  | Message                                                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `leyyo.timeseries.downsampling-tags`  | RedisTimeSeries compacts every series on its own, so it keeps all the tags: give tags: 'all' |
| `leyyo.timeseries.redis.filter-value` | A range for RedisTimeSeries has a value its filter cannot hold                               |
| `leyyo.timeseries.redis.no-module`    | The Redis server has no RedisTimeSeries; use Redis 8 or Redis Stack                          |
| `leyyo.timeseries.redis.not-a-number` | RedisTimeSeries stores only numbers; the string field \<field> cannot be written             |
| `leyyo.timeseries.retention-scope`    | RedisTimeSeries keeps a retention per series: name the measurement                           |

## Literals

The package defines no literals.

<!-- lists:end -->
