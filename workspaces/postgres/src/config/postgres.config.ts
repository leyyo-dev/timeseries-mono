import { Config, Field, Sealed } from '@leyyo/core';
import { SqlPostgresConfig, type SqlPostgresOptions } from '@leyyo/sql-postgres';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesPostgresConfig`, its token in `.configure(...)`. */
export const TIMESERIES_POSTGRES_CONFIG = FQN.of('TimeseriesPostgresConfig');

/**
 * The options of a PostgreSQL time series connection: those of the connection of
 * `@leyyo/sql-postgres` it runs on, and how points become rows.
 */
export interface TimeseriesPostgresOptions extends SqlPostgresOptions, TimeseriesOptions {
  /** The column of the time in every table; `time` when missing. */
  readonly timeColumn?: string | undefined;
}

/**
 * The config of a PostgreSQL time series connection, `TIMESERIES_POSTGRES_*`, read only when a
 * connection uses it (`.configure(TIMESERIES_POSTGRES_CONFIG)`). It is `SqlPostgresConfig` under its
 * own prefix: a key that is not set falls back to `SQL_POSTGRES_*` (after pg's own aliases), except
 * the password, which is a secret (`TIMESERIES_POSTGRES_PASSWORD` is set on its own).
 */
@Config(TIMESERIES_POSTGRES_CONFIG, {
  prefix: 'TIMESERIES_POSTGRES',
  onDemand: true,
  fallback: 'SQL_POSTGRES',
})
export class TimeseriesPostgresConfig
  extends SqlPostgresConfig
  implements TimeseriesPostgresOptions
{
  /** `TIMESERIES_POSTGRES_TIME_COLUMN`: the column of the time; `time` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  timeColumn: string | undefined;
  /** `TIMESERIES_POSTGRES_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /** `TIMESERIES_POSTGRES_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_POSTGRES_TIMEOUT_MS`: how long a call (and the open) may take; 5 minutes when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /**
   * `TIMESERIES_POSTGRES_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). Without it `SQL_POSTGRES_EAGER` is read (the fallback of the fork); `TIMESERIES_EAGER` wins
   * over both.
   */
  @Field('boolean | undefined')
  override eager: boolean | undefined = undefined;
}
