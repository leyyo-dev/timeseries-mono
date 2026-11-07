import { DeveloperError, logger } from '@leyyo/core';
import { createClient, type RedisClient, type RedisSetupOptions } from '@leyyo/cache-redis';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabase,
  TimeseriesQueryError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';

/** The options of node-redis's `createClient`. */
export type RedisClientOptions = NonNullable<RedisSetupOptions['redis']>;

/** Options a Redis time series setup collects, by setup method. */
export interface RedisTimeseriesSetupOptions extends TimeseriesSetupOptions {
  readonly redis?: RedisClientOptions;
}

/** The setup of `RedisTimeseries`: `.redis(...)`, `.timeseries(...)`, `.attach()`. */
export class RedisTimeseriesSetup extends TimeseriesSetup<
  RedisTimeseries,
  RedisTimeseriesSetupOptions
> {
  /**
   * The options of node-redis's `createClient`, passed through; Leyyo sets `disableOfflineQueue`.
   * The server keeps its data (persistence on), so it is never the cache's Redis.
   */
  redis(options: RedisClientOptions): this {
    return this.set('redis', options);
  }
}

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

const log = logger.named('leyyo.timeseries.redis');

/**
 * Time series in Redis (RedisTimeSeries, built into Redis 8):
 * `RedisTimeseries.create('metrics').redis({ url }).attach()`, on the node-redis of
 * `@leyyo/cache-redis`. Every field of a point is a series of its own, the key
 * `{measurement}:{field}` followed by `:{tag}={value}` for each tag in name order, created on the
 * first write with the tags as labels, plus `__measurement` and `__field`. A sample written twice
 * for the same time keeps the last value. Only numbers are stored: a `boolean` is `1` or `0`, a
 * `bigint` a number, a `string` refused. There are no text queries; reads go through `range`
 * (`TS.MRANGE`, aggregated in the process) or `native` (`FILTER __measurement=cpu`).
 */
export class RedisTimeseries extends TimeseriesDatabase<RedisClient> {
  override readonly hasQuery: boolean = false;
  private readonly _options: RedisClientOptions;

  /** The setup of a Redis time series connection. */
  static create(name?: string): RedisTimeseriesSetup {
    return new RedisTimeseriesSetup(name, (o, n) => new RedisTimeseries(n, o), ['redis']);
  }

  protected constructor(name: string | undefined, options: Readonly<RedisTimeseriesSetupOptions>) {
    super('redis', name, options.timeseries);
    // attach() checks that .redis(...) was called.
    this._options = options.redis ?? {};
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

  /** @throws {DeveloperError} `leyyo.timeseries.redis.no-module` without RedisTimeSeries. */
  protected async open(): Promise<RedisClient> {
    const client = createClient({ ...this._options, disableOfflineQueue: true });
    // Without a listener an error event would end the process; node-redis reconnects itself.
    client.on('error', (e: unknown) => {
      log.warn('A Redis time series connection failed', this.mapError(e, 'connection'));
    });
    try {
      await client.connect();
      const [info] = await client.sendCommand<unknown[]>(['COMMAND', 'INFO', 'TS.ADD']);
      if (info === null || info === undefined) {
        throw new DeveloperError(
          'leyyo.timeseries.redis.no-module',
          'The Redis server has no RedisTimeSeries; use Redis 8 or Redis Stack',
          { database: this.name },
        );
      }
    } catch (e) {
      client.destroy();
      throw e;
    }
    return client;
  }

  protected async shut(native: RedisClient): Promise<void> {
    await native.close();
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
          RedisTimeseries.keyOf(point.measurement, field, point.tags),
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
      { database: this.name, measurement, field },
    );
  }
}

/** A tag value of a row: the string, or `''` for a missing tag. */
function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
