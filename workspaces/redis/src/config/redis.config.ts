import { Config, Field } from '@leyyo/core';
import { CacheRedisConfig, type CacheRedisOptions } from '@leyyo/cache-redis';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesRedisConfig`, its token in `.configure(...)`. */
export const TIMESERIES_REDIS_CONFIG = FQN.of('TimeseriesRedisConfig');

/**
 * The options of a Redis time series connection: those of the connection of `@leyyo/cache-redis`
 * it runs on (`url`, `prefix`; the keys of the series carry no prefix).
 */
export interface TimeseriesRedisOptions extends CacheRedisOptions, TimeseriesOptions {}

/**
 * The config of a Redis time series connection, `TIMESERIES_REDIS_*`, read only when a connection
 * uses it (`.configure(TIMESERIES_REDIS_CONFIG)`). It is `CacheRedisConfig` under its own prefix: a
 * key that is not set falls back to `CACHE_REDIS_*`, except the URL, which is a secret
 * (`TIMESERIES_REDIS_URL` is set on its own).
 */
@Config(TIMESERIES_REDIS_CONFIG, {
  prefix: 'TIMESERIES_REDIS',
  onDemand: true,
  fallback: 'CACHE_REDIS',
})
export class TimeseriesRedisConfig extends CacheRedisConfig implements TimeseriesRedisOptions {
  /** `TIMESERIES_REDIS_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /** `TIMESERIES_REDIS_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_REDIS_TIMEOUT_MS`: how long a call (and the open) may take; 30 seconds when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /**
   * `TIMESERIES_REDIS_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). Without it `CACHE_REDIS_EAGER` is read (the fallback of the fork); `TIMESERIES_EAGER` wins
   * over both.
   */
  @Field('boolean | undefined')
  override eager: boolean | undefined = undefined;
}
