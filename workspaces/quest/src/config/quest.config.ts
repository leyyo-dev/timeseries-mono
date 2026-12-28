import {
  Config,
  Field,
  Host,
  Port,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import type { TimeseriesOptions } from '@leyyo/timeseries';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesQuestConfig`, its token in `.configure(...)`. */
export const TIMESERIES_QUEST_CONFIG = FQN.of('TimeseriesQuestConfig');

/**
 * The options of a QuestDB connection. More keys of the sender's configuration string and of the
 * pg pool go to `.native(...)`.
 */
export interface TimeseriesQuestOptions extends TimeseriesOptions {
  /** The host of the server. */
  readonly host: string;
  /** The port of the HTTP API, where points are written; 9000 when missing. */
  readonly httpPort?: number | undefined;
  /** The port of the PostgreSQL protocol, where queries run; 8812 when missing. */
  readonly pgPort?: number | undefined;
  /** The user; `admin` when missing. */
  readonly user?: string | undefined;
  /** The password; `quest` when missing. */
  readonly password?: string | undefined;
  /**
   * Whether both connections are encrypted; when missing, on with the certificate verified off
   * loopback and off on loopback.
   */
  readonly ssl?: boolean | undefined;
  /**
   * The most points that wait in memory for the writes before them; 100000 when missing. Writes run
   * one after another; one that would go over it fails with `TimeseriesQuotaError` at once.
   */
  readonly maxWaitingPoints?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback both
   * connections go with TLS and the certificate verified unless the connection has
   * `insecure: { reason }`, which lets `ssl: false`, `rejectUnauthorized: false` (pg) or
   * `tls_verify: 'unsafe_off'` (the sender) through. The reason is required in `staging` and
   * `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a QuestDB connection, `TIMESERIES_QUEST_*`, read only when a connection uses it
 * (`.configure(TIMESERIES_QUEST_CONFIG)`). QuestDB only speaks the PostgreSQL protocol for its
 * queries, so its config is its own, with no fallback to `SQL_POSTGRES_*` and no aliases
 * (`dsr.5.7`).
 */
@Config(TIMESERIES_QUEST_CONFIG, { prefix: 'TIMESERIES_QUEST', onDemand: true })
export class TimeseriesQuestConfig implements TimeseriesQuestOptions {
  /** `TIMESERIES_QUEST_HOST`: the host of the server. */
  @Field('leyyo.core.PlainText')
  @Host()
  @Sealed()
  host!: string;
  /** `TIMESERIES_QUEST_HTTP_PORT`: the port of the HTTP API; 9000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Sealed()
  httpPort: number | undefined;
  /** `TIMESERIES_QUEST_PG_PORT`: the port of the PostgreSQL protocol; 8812 when missing. */
  @Field('leyyo.core.Integer | undefined')
  @Port()
  @Sealed()
  pgPort: number | undefined;
  /** `TIMESERIES_QUEST_USER`: the user; `admin` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  user: string | undefined;
  /** `TIMESERIES_QUEST_PASSWORD`: the password; `quest` when missing. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `TIMESERIES_QUEST_SSL`: whether both connections are encrypted. */
  @Field('boolean | undefined')
  @Sealed()
  ssl: boolean | undefined;
  /** `TIMESERIES_QUEST_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
  /** `TIMESERIES_QUEST_MAX_BATCH_POINTS`: the most points written in one call; 5000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxBatchPoints: number | undefined;
  /**
   * `TIMESERIES_QUEST_MAX_WAITING_POINTS`: the most points that wait in memory for the writes before
   * them; 100000 when missing.
   */
  @Field('leyyo.core.Integer | undefined')
  maxWaitingPoints: number | undefined;
  /** `TIMESERIES_QUEST_MAX_ROWS`: the most rows one range or query reads; 100000 when missing. */
  @Field('leyyo.core.Integer | undefined')
  maxRows: number | undefined;
  /**
   * `TIMESERIES_QUEST_TIMEOUT_MS`: how long a call (and the open) may take; 5 minutes when missing, `0`
   * for no limit.
   */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
  /**
   * `TIMESERIES_QUEST_EAGER`: the connection opens at start; off when missing (it opens on its first
   * call). `TIMESERIES_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
