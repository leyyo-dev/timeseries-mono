import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesConfig`. */
export const TIMESERIES_CONFIG = FQN.of('TimeseriesConfig');

/**
 * The settings of every time series connection of the process, `TIMESERIES_*`: operations force an
 * open without code. It wins over the same key of a connection's own config
 * (`TIMESERIES_INFLUX_EAGER`) and over its `.configure(...)`.
 */
@Config(TIMESERIES_CONFIG, { prefix: 'TIMESERIES' })
export class TimeseriesConfig {
  /**
   * `TIMESERIES_EAGER`: every time series connection opens at start (`true`) or on its first call
   * (`false`); when unset each connection's own `eager` decides (off by default, on for the memory
   * database).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
