import {
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import type { BasicAuthProvider, BasicCredentials, TokenProvider } from '@leyyo/http';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesVictoriaConfig`, its token in `.configure(...)`. */
export const TIMESERIES_VICTORIA_CONFIG = FQN.of('TimeseriesVictoriaConfig');

/** The options of a VictoriaMetrics connection as its config carries them. */
export interface TimeseriesVictoriaConf extends TimeseriesOptions {
  /** The address of single-node VictoriaMetrics or of vminsert/vmselect behind one URL. */
  readonly url: string;
  /**
   * How long a request, and a call, may take; 5 minutes for a call when missing (the HTTP client's
   * own limit of a request), `0` for no limit of a call.
   */
  readonly timeoutMs?: number | undefined;
  /** The user of Basic auth (`-httpAuth.*`, vmauth), with `password`. */
  readonly user?: string | undefined;
  /** The password of `user`. */
  readonly password?: string | undefined;
  /** A bearer token of every request (vmauth), instead of a user and a password. */
  readonly token?: string | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660), given to the
   * `HttpClient`: off loopback the `url` must be `https://` unless the connection has
   * `insecure: { reason }`. The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The options of a VictoriaMetrics connection: those of the config, and what only code gives
 * (functions that give the credentials, headers).
 */
export interface TimeseriesVictoriaOptions extends TimeseriesVictoriaConf {
  /** Gives the bearer token of every request; wins over `token`. */
  readonly tokenProvider?: TokenProvider | undefined;
  /** The credentials of Basic auth, or a function giving them; wins over `user` and `password`. */
  readonly basicAuth?: BasicCredentials | BasicAuthProvider | undefined;
  /** Headers of every request; never `Authorization`. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/**
 * The config of a VictoriaMetrics connection, `TIMESERIES_VICTORIA_*`, read only when a connection
 * uses it (`.configure(TIMESERIES_VICTORIA_CONFIG)`). VictoriaMetrics has no client library, so
 * there are no aliases.
 */
@Config(TIMESERIES_VICTORIA_CONFIG, { prefix: 'TIMESERIES_VICTORIA', onDemand: true })
export class TimeseriesVictoriaConfig implements TimeseriesVictoriaConf {
  /** `TIMESERIES_VICTORIA_URL`: the address of VictoriaMetrics. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  url!: string;
  /**
   * `TIMESERIES_VICTORIA_TIMEOUT_MS`: how long a request, and a call, may take (`0`: no limit of a
   * call).
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /** `TIMESERIES_VICTORIA_USER`: the user of Basic auth. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  user: string | undefined;
  /** `TIMESERIES_VICTORIA_PASSWORD`: the password of Basic auth. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `TIMESERIES_VICTORIA_TOKEN`: a bearer token, instead of a user and a password. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  token: string | undefined;
  /** `TIMESERIES_VICTORIA_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /** `TIMESERIES_VICTORIA_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /** `TIMESERIES_VICTORIA_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_VICTORIA_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). `TIMESERIES_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
