import {
  Alias,
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesInfluxConfig`, its token in `.configure(...)`. */
export const TIMESERIES_INFLUX_CONFIG = FQN.of('TimeseriesInfluxConfig');

/**
 * The options of an InfluxDB 3 connection. The other options of the client (timeouts, the auth
 * scheme, write and query options) go to `.native(...)`.
 */
export interface TimeseriesInfluxOptions extends TimeseriesOptions {
  /** The address of the server, e.g. `https://influx.example:8181` (`http://localhost:8181` on loopback). */
  readonly host: string;
  /** The database the points go to and the queries run on. */
  readonly database: string;
  /** The token; missing for a server without authentication. */
  readonly token?: string | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * `host` must be `https://` with the certificate verified unless the connection has
   * `insecure: { reason }`. The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of an InfluxDB 3 connection, `TIMESERIES_INFLUX_*`, read only when a connection uses
 * it (`.configure(TIMESERIES_INFLUX_CONFIG)`). The client's own variables are aliases:
 * `INFLUX_HOST` and `INFLUX_DATABASE`; the token is a secret, so `INFLUX_TOKEN` is not.
 */
@Config(TIMESERIES_INFLUX_CONFIG, { prefix: 'TIMESERIES_INFLUX', onDemand: true })
export class TimeseriesInfluxConfig implements TimeseriesInfluxOptions {
  /** `TIMESERIES_INFLUX_HOST`, or `INFLUX_HOST`. */
  @Field('leyyo.core.PlainText')
  @Alias('INFLUX_HOST')
  @Sealed()
  host!: string;
  /** `TIMESERIES_INFLUX_DATABASE`, or `INFLUX_DATABASE`. */
  @Field('leyyo.core.PlainText')
  @Alias('INFLUX_DATABASE')
  @Sealed()
  database!: string;
  /** `TIMESERIES_INFLUX_TOKEN`: the token; missing without authentication. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  token: string | undefined;
  /** `TIMESERIES_INFLUX_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /** `TIMESERIES_INFLUX_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /** `TIMESERIES_INFLUX_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_INFLUX_TIMEOUT_MS`: how long a call (and the open) may take; 5 minutes when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /**
   * `TIMESERIES_INFLUX_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). `TIMESERIES_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
