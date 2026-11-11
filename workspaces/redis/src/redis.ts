import { DeveloperError, type HookSet } from '@leyyo/core';
import { cache } from '@leyyo/cache';
import {
  CacheRedis,
  redisSingleServer,
  type CacheRedisSetup,
  type RedisClient,
  type SingleServerUser,
} from '@leyyo/cache-redis';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  TimeseriesQueryError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesHook,
  type TimeseriesSettings,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';
import { TimeseriesRedisConfig, type TimeseriesRedisOptions } from './config/redis.config.ts';

/** The options of node-redis's `createClient`, as `@leyyo/cache-redis` takes them. */
export type RedisClientOptions = Parameters<CacheRedisSetup['native']>[0];

/**
 * The setup of `TimeseriesRedis`: `.configure(...)`, `.native(...)` with the options of node-redis
 * for a connection of its own, `.attach()`.
 */
export class TimeseriesRedisSetup extends TimeseriesSetup<
  TimeseriesRedis,
  TimeseriesRedisOptions,
  TimeseriesRedisOptions,
  RedisClientOptions
> {}

/** Names of node-redis's errors for a connection that broke or could not be made. */
const CONNECTION_ERRORS = new Set([
  'ConnectionTimeoutError',
  'SocketClosedUnexpectedlyError',
  'ClientClosedError',
  'ClientOfflineError',
  'SocketTimeoutError',
  'ReconnectStrategyError',
]);

/** Error codes of Node.js sockets. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'EPIPE',
]);

/** The label of the measurement and of the field on every series. */
const MEASUREMENT_LABEL = '__measurement';
const FIELD_LABEL = '__field';

/**
 * Time series in Redis (RedisTimeSeries, built into Redis 8):
 * `TimeseriesRedis.create().configure(TIMESERIES_REDIS_CONFIG).attach()` reads
 * `TIMESERIES_REDIS_*`, `.configure({ url })` takes the options. It runs on a connection of
 * `@leyyo/cache-redis`: an attached `CacheRedis` with the same `url` and `prefix` (and no
 * `.native(...)`), or one of its own, which it closes with itself. Every field of a point is a series of its own, the key
 * `{measurement}:{field}` followed by `:{tag}={value}` for each tag in name order, created on the
 * first write with the tags as labels, plus `__measurement` and `__field`. A sample written twice
 * for the same time keeps the last value. Only numbers are stored: a `boolean` is `1` or `0`, a
 * `bigint` a number, a `string` refused. There are no text queries; reads go through `range`
 * (`TS.MRANGE`, aggregated in the process) or `native` (`FILTER __measurement=cpu`). It runs on
 * one Redis server (or Sentinel) only: a Redis Cluster or a proxy is the developer error
 * `leyyo.cache.redis.not-single-server` when the connection opens.
 */
export class TimeseriesRedis extends TimeseriesBase<RedisClient, TimeseriesRedisOptions> {
  override readonly hasQuery: boolean = false;
  private readonly _library: RedisClientOptions | undefined;
  private _connection: CacheRedis | undefined;
  private _isOwned = false;

  /** The setup of a Redis time series connection. */
  static create(name?: string): TimeseriesRedisSetup {
    return new TimeseriesRedisSetup(
      name,
      (settings, n, library, hooks) => new TimeseriesRedis(n, settings, library, hooks),
      TimeseriesRedisConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesRedisOptions, TimeseriesRedisOptions>,
    library: RedisClientOptions | undefined,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('redis', name, settings, library, hooks);
    this._library = library;
  }

  /** The key of a field's series. */
  static keyOf(
    measurement: string,
    field: string,
    tags?: Readonly<Record<string, string>>,
  ): string {
    const parts = Object.entries(tags ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `:${k}=${v}`);
    return `${measurement}:${field}${parts.join('')}`;
  }

  /**
   * Shares an attached cache connection with the same parameters, or opens one of its own, and
   * checks that the server is a single one with RedisTimeSeries.
   * @throws {DeveloperError} `leyyo.timeseries.redis.no-module` without RedisTimeSeries,
   * `leyyo.cache.redis.not-single-server` when the server is a Redis Cluster or a proxy (the
   * shared connection's `.cluster()` / `.proxy()`, or what the server answers),
   * `leyyo.timeseries.ambiguous-share` when several attached connections match.
   */
  protected async open(): Promise<RedisClient> {
    const { url, prefix } = this.resolved();
    const setup = CacheRedis.create(this.name).configure({ url, prefix });
    const own = (this._library === undefined ? setup : setup.native(this._library)).$leyyo.build();
    const attached = cache.list().filter((c): c is CacheRedis => c instanceof CacheRedis);
    const shared = this.shareOf(own, attached, 'cache');
    const user = { area: 'timeseries', name: this.name };
    if (shared !== undefined) {
      // What the setup says comes first, before anything connects: TS.MRANGE reads one node of a
      // cluster, and a proxy does not pass it.
      redisSingleServer.assertShareable(shared, user);
    } else {
      await this._probe(url, prefix, user);
    }
    const connection = shared ?? own;
    // A shared connection may not be open yet when this host starts first; opening it again is
    // nothing, and its own host closes it.
    await connection.connect();
    let native: RedisClient;
    try {
      // The connection is set up as a single server (checked above), so its client is a single
      // one; a shared one is asked what it is (an own one was probed).
      native = connection.native as RedisClient;
      if (shared !== undefined) {
        await redisSingleServer.verify(native, user);
      }
      const [info] = await native.sendCommand<unknown[]>(['COMMAND', 'INFO', 'TS.ADD']);
      if (info === null || info === undefined) {
        throw new DeveloperError(
          'leyyo.timeseries.redis.no-module',
          'The Redis server has no RedisTimeSeries; use Redis 8 or Redis Stack',
          {
            database: this.name,
            hint: 'TimeseriesRedis writes with TS.ADD and reads with TS.RANGE, commands of the RedisTimeSeries module; a server without it cannot run them.',
            fix: `Point the "${this.name}" connection at a server with the module: Redis 8 or later (it is built in), or Redis Stack (redis/redis-stack-server).\nFor a server without the module, store the points in another driver, e.g. TimeseriesPostgres or TimeseriesInflux.`,
          },
        );
      }
    } catch (e) {
      if (shared === undefined) {
        await own.close();
      }
      throw e;
    }
    this._connection = connection;
    this._isOwned = shared === undefined;
    return native;
  }

  /**
   * Asks the server of its own connection what it is, before that connection opens. node-redis
   * opens a connection with `HELLO` (RESP3) and `CLIENT SETINFO`; a proxy such as Twemproxy closes
   * the socket on them, and node-redis reconnects forever, so the start would hang instead of
   * failing. The probe is set up as `.proxy()` (RESP2, no client info) and does not reconnect, so
   * it talks to a single server, a cluster node and a proxy alike, once.
   * @throws {DeveloperError} `leyyo.cache.redis.not-single-server` for a cluster node or a proxy.
   */
  private async _probe(
    url: string,
    prefix: string | undefined,
    user: SingleServerUser,
  ): Promise<void> {
    const library = this._library;
    const probe = CacheRedis.create(this.name)
      .configure({ url, prefix })
      .native({ ...library, socket: { ...library?.socket, reconnectStrategy: false } })
      .proxy()
      .$leyyo.build();
    try {
      await probe.connect();
      // A probe set up as .proxy() is a single client.
      await redisSingleServer.verify(probe.native as RedisClient, user);
    } finally {
      await probe.close();
    }
  }

  protected async shut(): Promise<void> {
    const connection = this._connection;
    const isOwned = this._isOwned;
    this._connection = undefined;
    this._isOwned = false;
    if (isOwned) {
      await connection?.close();
    }
  }

  protected async sendPing(native: RedisClient): Promise<void> {
    await native.ping();
  }

  /** @throws {DeveloperError} `leyyo.timeseries.redis.not-a-number` for a string field. */
  protected async append(
    native: RedisClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    const multi = native.multi();
    for (const point of points) {
      for (const [field, value] of Object.entries(point.fields)) {
        multi.ts.add(
          TimeseriesRedis.keyOf(point.measurement, field, point.tags),
          point.time.getTime(),
          this._numberOf(value, point.measurement, field),
          {
            ON_DUPLICATE: 'LAST',
            LABELS: {
              ...point.tags,
              [MEASUREMENT_LABEL]: point.measurement,
              [FIELD_LABEL]: field,
            },
          },
        );
      }
    }
    await multi.execAsPipeline();
  }

  /** `TS.MRANGE` over the series of the field; the base aggregates the raw samples. */
  protected async fetch(
    native: RedisClient,
    range: TimeseriesRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const filter = [
      `${MEASUREMENT_LABEL}=${range.measurement}`,
      `${FIELD_LABEL}=${range.field}`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => `${k}=${v}`),
    ];
    const series = await native.ts.mRangeWithLabels(
      range.from.getTime(),
      range.to.getTime() - 1,
      filter,
    );
    return Object.values(series).flatMap((s) => {
      const labels = s.labels as Readonly<Record<string, unknown>>;
      const tags = Object.fromEntries(groupBy.map((g) => [g, stringOf(labels[g])]));
      return s.samples.map((i) => ({ time: new Date(i.timestamp), value: i.value, tags }));
    });
  }

  protected run<R>(): Promise<TimeseriesResult<R>> {
    // hasQuery is false: the base never calls it.
    return Promise.resolve({ rows: [] });
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    if (CONNECTION_ERRORS.has(e.constructor.name)) {
      return TimeseriesUnavailableError;
    }
    if ('code' in e && typeof e.code === 'string' && NETWORK_CODES.has(e.code)) {
      return TimeseriesUnavailableError;
    }
    const replies = 'replies' in e && Array.isArray(e.replies) ? (e.replies as unknown[]) : [];
    const failed = replies.find((r) => r instanceof Error);
    const message = failed instanceof Error ? failed.message : e.message;
    if (/^(WRONGPASS|NOAUTH|NOPERM)/.test(message)) {
      return TimeseriesAuthenticationError;
    }
    return /^(TSDB|ERR|WRONGTYPE)/.test(message) ? TimeseriesQueryError : undefined;
  }

  /** The number Redis stores for a field value. */
  private _numberOf(value: unknown, measurement: string, field: string): number {
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'bigint') {
      return Number(value);
    }
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    throw new DeveloperError(
      'leyyo.timeseries.redis.not-a-number',
      'RedisTimeSeries stores only numbers; a string field cannot be written',
      {
        database: this.name,
        measurement,
        field,
        hint: 'A RedisTimeSeries key holds one number per time; it has no room for text.',
        fix: `Write field ${field} as a number, a bigint or a boolean (stored as 1 or 0).\nKeep text as a tag instead ({ tags: { status } }), or store text values with a driver that has string fields (TimeseriesInflux, TimeseriesPostgres).`,
      },
    );
  }
}

/** A tag value of a row: the string, or `''` for a missing tag. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
