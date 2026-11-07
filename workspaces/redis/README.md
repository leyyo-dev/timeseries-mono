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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/timeseries-redis

Time series in Redis (RedisTimeSeries, built into Redis 8), on the node-redis of
`@leyyo/cache-redis`.

```ts
import { RedisTimeseries } from '@leyyo/timeseries-redis';

const live = RedisTimeseries.create('live').redis({ url }).attach();
await live.write([{ measurement: 'cpu', tags: { host: 'a' }, fields: { usage: 0.4 } }]);
await live.native.ts.mRange('-', '+', '__measurement=cpu');
```

Every field is a series of its own: the key `{measurement}:{field}:{tag}={value}...` (tags in name
order), with the tags, `__measurement` and `__field` as labels. Only numbers are stored; a
`boolean` is `1` or `0`, a string is refused. There are no text queries (`hasQuery` is false); reads go through `range` (`TS.MRANGE`) or
`native`.
Use a Redis that keeps its data, never the cache's Redis.
