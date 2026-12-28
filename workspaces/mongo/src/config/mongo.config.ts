import { Config, Field, Sealed } from '@leyyo/core';
import { DocumentMongodbConfig, type DocumentMongodbOptions } from '@leyyo/document-mongodb';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesMongoConfig`, its token in `.configure(...)`. */
export const TIMESERIES_MONGO_CONFIG = FQN.of('TimeseriesMongoConfig');

/**
 * The options of a MongoDB time series connection: those of the connection of
 * `@leyyo/document-mongodb` it runs on, and how points become documents.
 */
export interface TimeseriesMongoOptions extends DocumentMongodbOptions, TimeseriesOptions {
  /** The field of the time in every document; `time` when missing. */
  readonly timeField?: string | undefined;
  /** The field of the tags in every document; `tags` when missing. */
  readonly metaField?: string | undefined;
}

/**
 * The config of a MongoDB time series connection, `TIMESERIES_MONGO_*`, read only when a connection
 * uses it (`.configure(TIMESERIES_MONGO_CONFIG)`). It is `DocumentMongodbConfig` under its own
 * prefix: a key that is not set falls back to `DOCUMENT_MONGODB_*`, except the URL and the
 * password, which are secrets (`TIMESERIES_MONGO_URL` is set on its own).
 */
@Config(TIMESERIES_MONGO_CONFIG, {
  prefix: 'TIMESERIES_MONGO',
  onDemand: true,
  fallback: 'DOCUMENT_MONGODB',
})
export class TimeseriesMongoConfig extends DocumentMongodbConfig implements TimeseriesMongoOptions {
  /** `TIMESERIES_MONGO_TIME_FIELD`: the field of the time; `time` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  timeField: string | undefined;
  /** `TIMESERIES_MONGO_META_FIELD`: the field of the tags; `tags` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  metaField: string | undefined;
  /** `TIMESERIES_MONGO_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /** `TIMESERIES_MONGO_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_MONGO_TIMEOUT_MS`: how long a call (and the open) may take; 5 minutes when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /**
   * `TIMESERIES_MONGO_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). Without it `DOCUMENT_MONGODB_EAGER` is read (the fallback of the fork); `TIMESERIES_EAGER` wins
   * over both.
   */
  @Field('boolean | undefined')
  override eager: boolean | undefined = undefined;
}
