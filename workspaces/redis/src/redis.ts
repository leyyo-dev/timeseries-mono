import { DeveloperError, type HookSet } from '@leyyo/core';
import { cache, CacheQuotaError, CacheServerError, CacheUnavailableError } from '@leyyo/cache';
import {
  CacheRedis,
  redisSingleServer,
  type CacheRedisSetup,
  type RedisClient,
} from '@leyyo/cache-redis';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  timeseriesDriverTool,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  type TimeseriesAggregate,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesDownsampling,
  type TimeseriesRetention,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { TimeseriesRedisConfig, type TimeseriesRedisOptions } from './config/redis.config.ts';
import { redisErrors } from '@leyyo/util-redis';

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

/** The part of the key of a record after the connection's prefix (`getRecord`, `setRecordIf`). */
const RECORDS = 'leyyo_timeseries_records';

/**
 * Compares and writes a record in one script, which Redis runs without any other command in
 * between: `KEYS[1]` the record, `ARGV[1]` the value expected, `ARGV[2]` the next one (none: the
 * record is removed). Answers 1 when it wrote, 0 when the record held another value or none.
 */
const COMPARE_AND_SET = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
if #ARGV == 1 then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2])
end
return 1`;

/**
 * The part of the key of the policies after the connection's prefix: a hash, a field per
 * measurement, its retention and downsampling rules as JSON (`PolicyEntry`).
 */
const POLICIES = 'leyyo_timeseries_policies';

/** How long a connection uses the policies it read before it reads them again. */
const POLICY_REFRESH_MS = 60_000;

/** The most series a connection remembers as having their downsampling rules; then it forgets them. */
const MAX_RULED = 100_000;

/** The policies of a measurement, as the hash of the policies keeps them. */
interface PolicyEntry {
  /** The retention of its series; none when missing. */
  readonly keepMs?: number;
  /** Its downsampling rules, one per `into`. */
  readonly rules?: readonly TimeseriesDownsampling[];
}

/**
 * How many series one round of a range reads when more series match than `maxRows`: each with
 * `TS.RANGE`, so one round holds at most what is left of `maxRows` plus this many samples.
 */
const KEY_BATCH = 500;

/**
 * How many times `maxRows` samples of buckets one read of a range may hold; more are read in rounds
 * of series, at least this many at once.
 */
const ROUND_SERIES = 10;

/**
 * The default of `timeoutMs`: a single Redis answers one command at a time, so a call that takes
 * longer has lost its connection, or blocks the server for every other client.
 */
const DEFAULT_TIMEOUT_MS = 30_000;

/** The label of the measurement and of the field on every series. */
const MEASUREMENT_LABEL = '__measurement';
const FIELD_LABEL = '__field';

/** The separators of a key, escaped with `\` in its parts (with `\` itself). */
const KEY_ESCAPES = /[\\:=]/g;

/**
 * Characters a value of a `TS.MRANGE` filter cannot hold: they would change the filter (`!=`,
 * `(a,b)` lists, quotes) or are white space and control characters.
 */
const FILTER_RESERVED = /[=!(),"'\\\s\p{Cc}]/u;

/**
 * Time series in Redis (RedisTimeSeries, built into Redis 8):
 * `TimeseriesRedis.create().configure(TIMESERIES_REDIS_CONFIG).attach()` reads
 * `TIMESERIES_REDIS_*`, `.configure({ url })` takes the options. It runs on a connection of
 * `@leyyo/cache-redis`: an attached `CacheRedis` with the same `url` and `prefix` (and no
 * `.native(...)`), or one of its own, which it closes with itself. Every field of a point is a series of its own, the key
 * `{measurement}:{field}` followed by `:{tag}={value}` for each tag in name order (`\`, `:` and
 * `=` in a part escaped with `\`), created on the first write with the tags as labels, plus `__measurement` and `__field`. A sample written twice
 * for the same time keeps the last value. Only numbers are stored: a `boolean` is `1` or `0`, a
 * `bigint` a number, a `string` refused. There are no text queries; reads go through `range`
 * (`TS.MRANGE`, aggregated in the process; the measurement, the field and the `where` values must
 * not be empty nor hold `= ! ( ) , " ' \`, white space or control characters) or `native` (`FILTER __measurement=cpu`). It runs on
 * one Redis server only (no Redis Sentinel): a Redis Cluster or a proxy is the developer error
 * `leyyo.cache.redis.not-single-server` when the connection opens.
 */
/** The buckets of one series as RedisTimeSeries aggregated them, with its `groupBy` group. */
interface BucketSeries {
  readonly tags: Readonly<Record<string, string>>;
  /** The values of the `groupBy` tags, as one key. */
  readonly group: string;
  readonly samples: readonly { readonly timestamp: number; readonly value: number }[];
}

/**
 *
 */
export class TimeseriesRedis extends TimeseriesBase<RedisClient, TimeseriesRedisOptions> {
  override readonly hasQuery: boolean = false;
  protected override readonly hasNativeAggregation: boolean = true;
  private readonly _library: RedisClientOptions | undefined;
  /**
   * The connection of `@leyyo/cache-redis` behind each client it opened, its own or a shared one. A
   * client that opened after the timeout of connect stays here until `shut` closes it, so it never
   * takes the live one's place.
   */
  private readonly _opened = new Map<
    RedisClient,
    { readonly connection: CacheRedis; readonly isOwned: boolean }
  >();
  /** The policies read from the hash, by measurement, and when. */
  private _policies:
    { readonly readAt: number; readonly map: Map<string, PolicyEntry> } | undefined;
  /** The series whose downsampling rules are in place, checked once per process. */
  private readonly _ruled = new Set<string>();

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

  /**
   * The key of a field's series; `\`, `:` and `=` in its parts are escaped with `\`, so two series
   * never share a key.
   */
  static keyOf(
    measurement: string,
    field: string,
    tags?: Readonly<Record<string, string>>,
  ): string {
    const parts = Object.entries(tags ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `:${TimeseriesRedis._escapeKey(k)}=${TimeseriesRedis._escapeKey(v)}`);
    return `${TimeseriesRedis._escapeKey(measurement)}:${TimeseriesRedis._escapeKey(field)}${parts.join('')}`;
  }

  /**
   * The `TS.MRANGE` filter of a range: the measurement, the field and the `where` tags, each
   * `label=value`. The base checked the tag names; the values are checked here.
   * @throws {DeveloperError} `leyyo.timeseries.redis.filter-value` for a value that is empty or
   * holds a character the filter syntax reserves.
   */
  static filterOf(range: TimeseriesFieldRange): string[] {
    const pairs: [string, string][] = [
      [MEASUREMENT_LABEL, range.measurement],
      [FIELD_LABEL, range.field],
      ...Object.entries(range.where ?? {}),
    ];
    for (const [label, value] of pairs) {
      if (value === '' || FILTER_RESERVED.test(value)) {
        throw new DeveloperError(
          'leyyo.timeseries.redis.filter-value',
          'A range for RedisTimeSeries has a value its filter cannot hold',
          {
            measurement: range.measurement,
            field: range.field,
            label,
            hint: 'TS.MRANGE filters by label=value; an empty value matches series without the label, and = ! ( ) , quotes, backslashes, white space or control characters change the filter (label!=value, label=(a,b)).',
            fix: `Read with a plain value for ${label}: not empty, without = ! ( ) , " ' \\, white space or control characters.\nRefuse such input where it enters the application, or keep these series in a driver that binds its parameters (TimeseriesPostgres, TimeseriesInflux).`,
          },
        );
      }
    }
    return pairs.map(([label, value]) => `${label}=${value}`);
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
    const { url, prefix, insecure, commandTimeoutMs } = this.resolved();
    const user = { area: 'timeseries', name: this.name };
    // Its own connection asks the server what it is before it opens (`@leyyo/cache-redis`).
    const setup = CacheRedis.create(this.name)
      .configure({ url, prefix, insecure, commandTimeoutMs })
      .singleServer(user);
    const own = (this._library === undefined ? setup : setup.native(this._library)).$leyyo.build();
    const attached = cache.list().filter((c): c is CacheRedis => c instanceof CacheRedis);
    const shared = this.shareOf(own, attached, 'cache');
    if (shared !== undefined) {
      // What the setup says comes first, before anything connects: TS.MRANGE reads one node of a
      // cluster, and a proxy does not pass it.
      redisSingleServer.assertShareable(shared, user);
    }
    const connection = shared ?? own;
    // A shared connection may not be open yet when this host starts first; opening it again is
    // nothing, and its own host closes it.
    await connection.connect();
    let native: RedisClient;
    try {
      // The connection is set up as a single server (checked above), so its client is a single
      // one; a shared one is asked what it is (an own one asked before it opened).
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
            connection: this.name,
            driver: this.tech,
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
    this._opened.set(native, { connection, isOwned: shared === undefined });
    return native;
  }

  /** The connection of `@leyyo/cache-redis` it works on, its own or a shared one, once it is open. */
  get connection(): CacheRedis | undefined {
    if (!this.isConnected) {
      return undefined;
    }
    const live = this.native;
    for (const [opened, entry] of this._opened) {
      if (this.clientOf(opened) === live) {
        return entry.connection;
      }
    }
    return undefined;
  }

  protected async shut(native: RedisClient): Promise<void> {
    // A late client of a shared connection is the live one's connection too: it stays open.
    if (this.isConnected && this._opened.get(native)?.connection === this.connection) {
      return;
    }
    const opened = this._opened.get(native);
    this._opened.delete(native);
    if (opened?.isOwned === true) {
      await opened.connection.close();
    }
  }

  /**
   * The current client of the connection behind `native`: `@leyyo/cache-redis` replaces the client
   * of a connection whose command ran out of time and closes the old one, so the client `open`
   * gave is never kept; every call reads it from the connection. The one `open` gave once the
   * connection is closed.
   */
  protected override clientOf(native: RedisClient): RedisClient {
    const connection = this._opened.get(native)?.connection;
    if (connection === undefined) {
      return native;
    }
    try {
      // Opened as a single server (checked in open), so its client is a single one.
      return connection.native as RedisClient;
    } catch (e) {
      // `leyyo.cache.not-open`: the connection was closed; its old client answers with its error.
      if (e instanceof DeveloperError) {
        return native;
      }
      throw e;
    }
  }

  protected override get callTimeoutMs(): number {
    return this.resolved().timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * node-redis waits for the answer of a sent command for good, and the time limit of
   * `@leyyo/cache-redis` holds for its own commands only: a ping of it that gets no answer either
   * makes it replace the client.
   */
  protected override callTimedOut(op: string): void {
    if (op !== 'connect') {
      void this.connection?.ping().catch(() => undefined);
    }
  }

  protected async sendPing(native: RedisClient): Promise<void> {
    await native.ping();
  }

  /**
   * Adds the samples of every field in one pipeline. A series made by the write takes the
   * retention of its measurement (`RETENTION`, which Redis reads only when it makes a series); a
   * series of a measurement with downsampling rules that this process has not checked yet is made
   * first (`TS.CREATE`) and gets its rules before its samples go in (`_ensureRules`), so the
   * policies of the migrations hold for the series that come later too, from their first sample.
   * @throws {DeveloperError} `leyyo.timeseries.redis.not-a-number` for a string field.
   */
  protected async append(
    native: RedisClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    const policies = await this._policiesOf(native);
    const samples: {
      key: string;
      time: number;
      value: number;
      options: { RETENTION?: number; LABELS: Record<string, string> };
    }[] = [];
    const fresh = new Map<
      string,
      {
        measurement: string;
        tags: Record<string, string>;
        field: string;
        options: { RETENTION?: number; LABELS: Record<string, string> };
      }
    >();
    for (const point of points) {
      const policy = policies.get(point.measurement);
      for (const [field, value] of Object.entries(point.fields)) {
        const key = TimeseriesRedis.keyOf(point.measurement, field, point.tags);
        const options = {
          ...(policy?.keepMs === undefined ? {} : { RETENTION: policy.keepMs }),
          LABELS: {
            ...point.tags,
            [MEASUREMENT_LABEL]: point.measurement,
            [FIELD_LABEL]: field,
          },
        };
        samples.push({
          key,
          time: point.time.getTime(),
          value: this._numberOf(value, point.measurement, field),
          options,
        });
        const isRuled = policy?.rules?.some((r) => r.fields.includes(field)) === true;
        if (isRuled && !this._ruled.has(key)) {
          fresh.set(key, {
            measurement: point.measurement,
            tags: { ...point.tags },
            field,
            options,
          });
        }
      }
    }
    for (const [key, { measurement, tags, field, options }] of fresh) {
      await this._createSeries(native, key, options);
      const rules = policies.get(measurement)?.rules ?? [];
      await this._ensureRules(native, key, tags, field, rules);
    }
    const multi = native.multi();
    for (const sample of samples) {
      multi.ts.add(sample.key, sample.time, sample.value, {
        ON_DUPLICATE: 'LAST',
        ...sample.options,
      });
    }
    await multi.execAsPipeline();
  }

  /** Makes a series (`TS.CREATE`); one that exists, made by another write, stays as it is. */
  private async _createSeries(
    native: RedisClient,
    key: string,
    options: { RETENTION?: number; LABELS: Record<string, string> },
  ): Promise<void> {
    try {
      await native.ts.create(key, options);
    } catch (e) {
      if (!(e instanceof Error) || !/already exists/i.test(e.message)) {
        throw e;
      }
    }
  }

  /**
   * Sets the retention of every series of a measurement (`TS.ALTER ... RETENTION`; `0` keeps them
   * for ever) and keeps it in the hash of the policies, so series made later take it too. The
   * series of its downsampling rules keep their own (`keepMs` of the rule).
   * @throws {DeveloperError} `leyyo.timeseries.retention-scope` without a measurement,
   * `leyyo.timeseries.redis.filter-value` for a measurement the filter cannot hold.
   */
  protected override async applyRetention(
    native: RedisClient,
    retention: TimeseriesRetention,
  ): Promise<void> {
    const measurement = retention.measurement;
    if (measurement === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.retention-scope',
        'RedisTimeSeries keeps a retention per series: name the measurement',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Every field of every tag set is a key of its own with its own RETENTION; the driver sets it for the series of one measurement.',
          fix: "Name the measurement: timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs }), one step per measurement.",
        },
      );
    }
    const filter = this._filterOf(measurement, []);
    await this._savePolicy(native, measurement, (entry) => ({
      ...entry,
      keepMs: retention.keepMs,
    }));
    const keys = await native.ts.queryIndex(filter);
    for (let start = 0; start < keys.length; start += KEY_BATCH) {
      const multi = native.multi();
      for (const key of keys.slice(start, start + KEY_BATCH)) {
        multi.ts.alter(key, { RETENTION: retention.keepMs });
      }
      await multi.execAsPipeline();
    }
  }

  /**
   * Adds a compaction rule (`TS.CREATERULE`) from every series of the measurement's `fields` to a
   * series of `into` with the same tags (the key `{into}:{field}:{tags}`, made with `TS.CREATE`
   * and the retention `keepMs`), and keeps the rule in the hash of the policies, so series made
   * later get it on their first write. A compaction covers the samples added after it; the samples
   * already in a series are not aggregated. A rule into the same `into` replaces the kept one; the
   * rules already made stay.
   * @throws {DeveloperError} `leyyo.timeseries.downsampling-tags` for a list of tags,
   * `leyyo.timeseries.redis.filter-value` for a measurement or a field the filter cannot hold.
   */
  protected override async applyDownsampling(
    native: RedisClient,
    rule: TimeseriesDownsampling,
  ): Promise<void> {
    if (rule.tags !== 'all') {
      throw new DeveloperError(
        'leyyo.timeseries.downsampling-tags',
        "RedisTimeSeries compacts every series on its own, so it keeps all the tags: give tags: 'all'",
        {
          connection: this.name,
          driver: this.tech,
          measurement: rule.measurement,
          into: rule.into,
          hint: 'A compaction rule goes from one series (one field of one tag set) to one series; RedisTimeSeries cannot aggregate several series into one as points come.',
          fix: "Give tags: 'all', and merge tags when reading the buckets (range of the into measurement with groupBy).",
        },
      );
    }
    const filter = this._filterOf(rule.measurement, rule.fields);
    this._filterOf(rule.into, []);
    await this._savePolicy(native, rule.measurement, (entry) => ({
      ...entry,
      rules: [...(entry.rules ?? []).filter((r) => r.into !== rule.into), { ...rule }],
    }));
    const keys = await native.ts.queryIndex(filter);
    for (const key of keys) {
      const all = (await native.ts.info(key)).labels;
      const field = all.find((l) => l.name === FIELD_LABEL)?.value ?? '';
      const labels = Object.fromEntries(
        all
          .filter((l) => l.name !== FIELD_LABEL && l.name !== MEASUREMENT_LABEL)
          .map((l) => [l.name, l.value]),
      );
      this._ruled.delete(key);
      await this._ensureRules(native, key, labels, field, [rule]);
      if (rule.keepMs !== undefined) {
        await native.ts.alter(TimeseriesRedis.keyOf(rule.into, field, labels), {
          RETENTION: rule.keepMs,
        });
      }
    }
  }

  /**
   * Makes the compaction rules of a series that are missing: the series of `into` (`TS.CREATE`,
   * another process may make it first) and the rule (`TS.CREATERULE`), for each rule that
   * aggregates the field. Remembers the series, so it is checked once per process.
   */
  private async _ensureRules(
    native: RedisClient,
    key: string,
    tags: Readonly<Record<string, string>>,
    field: string,
    rules: readonly TimeseriesDownsampling[],
  ): Promise<void> {
    const made = new Set((await native.ts.info(key)).rules.map((r) => r.key));
    for (const rule of rules) {
      if (!rule.fields.includes(field)) {
        continue;
      }
      const destination = TimeseriesRedis.keyOf(rule.into, field, tags);
      if (made.has(destination)) {
        continue;
      }
      await this._createSeries(native, destination, {
        ...(rule.keepMs === undefined ? {} : { RETENTION: rule.keepMs }),
        LABELS: { ...tags, [MEASUREMENT_LABEL]: rule.into, [FIELD_LABEL]: field },
      });
      try {
        await native.ts.createRule(
          key,
          destination,
          rule.fn.toUpperCase() as Uppercase<TimeseriesDownsampling['fn']>,
          rule.everyMs,
        );
      } catch (e) {
        // Another process made the rule since TS.INFO was read.
        if (!(e instanceof Error) || !/already has a src rule/i.test(e.message)) {
          throw e;
        }
      }
    }
    if (this._ruled.size >= MAX_RULED) {
      this._ruled.clear();
    }
    this._ruled.add(key);
  }

  /**
   * The `TS.QUERYINDEX` filter of a measurement and its fields (all of them when empty).
   * @throws {DeveloperError} `leyyo.timeseries.redis.filter-value`.
   */
  private _filterOf(measurement: string, fields: readonly string[]): string[] {
    const probe = { measurement, from: new Date(0), to: new Date(1) };
    const filter = TimeseriesRedis.filterOf({ ...probe, field: fields[0] ?? measurement });
    for (const field of fields.slice(1)) {
      TimeseriesRedis.filterOf({ ...probe, field });
    }
    return [
      filter[0] ?? '',
      ...(fields.length === 0 ? [] : [`${FIELD_LABEL}=(${fields.join(',')})`]),
    ];
  }

  /**
   * The policies of the measurements, read from the hash at most once per `POLICY_REFRESH_MS`:
   * a policy a migration of another process set holds for this one's new series within a minute.
   */
  private async _policiesOf(native: RedisClient): Promise<Map<string, PolicyEntry>> {
    const cached = this._policies;
    if (cached !== undefined && Date.now() - cached.readAt < POLICY_REFRESH_MS) {
      return cached.map;
    }
    const raw = await native.sendCommand<unknown>(['HGETALL', this._prefixed(POLICIES, 'write')]);
    // RESP2 answers a flat list of fields and values, RESP3 a map.
    const pairs: [unknown, unknown][] = [];
    if (Array.isArray(raw)) {
      for (let index = 0; index + 1 < raw.length; index += 2) {
        pairs.push([raw[index], raw[index + 1]]);
      }
    } else if (raw instanceof Map) {
      pairs.push(...(raw as Map<unknown, unknown>).entries());
    } else if (typeof raw === 'object' && raw !== null) {
      pairs.push(...Object.entries(raw));
    }
    const map = new Map<string, PolicyEntry>();
    for (const [measurement, value] of pairs) {
      map.set(String(measurement), JSON.parse(String(value)) as PolicyEntry);
    }
    this._policies = { readAt: Date.now(), map };
    return map;
  }

  /** Changes the policy of a measurement in the hash, and reads the hash again on the next write. */
  private async _savePolicy(
    native: RedisClient,
    measurement: string,
    change: (entry: PolicyEntry) => PolicyEntry,
  ): Promise<void> {
    const name = this._prefixed(POLICIES, 'policy');
    const raw = await native.sendCommand<string | null>(['HGET', name, measurement]);
    const entry = raw === null ? {} : (JSON.parse(raw) as PolicyEntry);
    await native.sendCommand(['HSET', name, measurement, JSON.stringify(change(entry))]);
    this._policies = undefined;
  }

  /**
   * The number RedisTimeSeries stores for a field value.
   * @throws {DeveloperError} `leyyo.timeseries.redis.not-a-number` for a string.
   */
  private _numberOf(value: unknown, measurement: string, field: string): number {
    const number = timeseriesDriverTool.toNumber(value);
    if (number === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.redis.not-a-number',
        `RedisTimeSeries stores only numbers; the string field ${field} cannot be written`,
        {
          connection: this.name,
          driver: this.tech,
          measurement,
          field,
          hint: 'RedisTimeSeries keeps one number per time; it has no room for text.',
          fix: `Write field ${field} as a number, a bigint or a boolean (stored as 1 or 0).\nKeep text as a tag instead ({ tags: { status } }), or store text values with a driver that has string fields (TimeseriesInflux, TimeseriesPostgres).`,
        },
      );
    }
    return number;
  }

  /**
   * The rows of a range: the raw samples without `aggregate` (`_fetchRaw`), else its buckets,
   * aggregated in the database (`_fetchBuckets`), so `maxRows` counts buckets as on the other
   * drivers. Where the database cannot give the buckets of a group (`first` or `last` over several
   * series of one `groupBy` group: a bucket does not say when its sample came; more series than
   * `maxRows`), the raw samples are read and bucketed here, and `maxRows` counts the raw samples.
   * @throws {DeveloperError} `leyyo.timeseries.redis.filter-value` (`filterOf`).
   * @throws {TimeseriesTooManyRowsError} when the rows read pass `maxRows`.
   */
  protected async fetch(
    native: RedisClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const aggregate = range.aggregate;
    if (aggregate === undefined) {
      return this._fetchRaw(native, range);
    }
    const buckets = await this._fetchBuckets(native, range, aggregate.fn, aggregate.everyMs);
    return (
      buckets ??
      timeseriesDriverTool.bucketsOf(
        await this._fetchRaw(native, range),
        aggregate.fn,
        aggregate.everyMs,
      )
    );
  }

  /**
   * The buckets of a range, aggregated by RedisTimeSeries (`TS.MRANGE ... ALIGN 0 AGGREGATION`,
   * buckets aligned to the epoch like the other drivers'), the series of one `groupBy` group
   * merged: `sum` and `count` add up, `min` and `max` take theirs, `avg` divides the sums by the
   * counts when a group has several series. `undefined` when the database cannot give them
   * (`first`/`last` over several series of a group, more series than `maxRows`).
   * @throws {TimeseriesTooManyRowsError} when a series or the merged buckets pass `maxRows`.
   */
  private async _fetchBuckets(
    native: RedisClient,
    range: TimeseriesFieldRange,
    fn: TimeseriesAggregate,
    everyMs: number,
  ): Promise<TimeseriesRangeRow[] | undefined> {
    const groupBy = range.groupBy ?? [];
    const filter = TimeseriesRedis.filterOf(range);
    const from = range.from.getTime();
    const to = range.to.getTime() - 1;
    const max = this.maxRows;
    const keys = await native.ts.queryIndex(filter);
    if (keys.length === 0) {
      return [];
    }
    if (keys.length > max) {
      return undefined;
    }
    const size = Math.min(Math.ceil((to - from) / everyMs) + 1, max + 1);
    if (keys.length * size > max * ROUND_SERIES) {
      return this._bucketsInRounds(native, range, fn, everyMs, keys, size);
    }
    const read = async (type: TimeseriesAggregate): Promise<BucketSeries[]> => {
      const series = await native.ts.mRangeWithLabels(from, to, filter, {
        COUNT: max + 1,
        ALIGN: 0,
        AGGREGATION: {
          type: type.toUpperCase() as Uppercase<TimeseriesAggregate>,
          timeBucket: everyMs,
        },
      });
      return Object.values(series).map((one) => {
        if (one.samples.length > max) {
          throw this.tooManyRows('range');
        }
        const tags = Object.fromEntries(
          groupBy.map((g) => [g, timeseriesDriverTool.stringOf(one.labels[g])]),
        );
        return { tags, group: JSON.stringify(groupBy.map((g) => tags[g])), samples: one.samples };
      });
    };
    let series = await read(fn === 'avg' ? 'sum' : fn);
    const sizes = new Map<string, number>();
    for (const one of series) {
      sizes.set(one.group, (sizes.get(one.group) ?? 0) + 1);
    }
    const isShared = [...sizes.values()].some((n) => n > 1);
    if (isShared && (fn === 'first' || fn === 'last')) {
      return undefined;
    }
    if (fn === 'avg' && !isShared) {
      series = await read('avg');
      return this._mergedRows(series, 'avg');
    }
    if (fn !== 'avg') {
      return this._mergedRows(series, fn);
    }
    const sums = this._merged(series, 'sum');
    const counts = this._merged(await read('count'), 'count');
    return this._averages(sums, counts);
  }

  /**
   * The buckets of a range whose series could hold many times `maxRows` buckets together: read
   * with `TS.RANGE` in rounds of series and merged as they come, so the memory holds the merged
   * buckets and one round. `undefined` for `first`/`last` over several series of a group.
   * @throws {TimeseriesTooManyRowsError} when a series or the merged buckets pass `maxRows`.
   */
  private async _bucketsInRounds(
    native: RedisClient,
    range: TimeseriesFieldRange,
    fn: TimeseriesAggregate,
    everyMs: number,
    keys: readonly string[],
    size: number,
  ): Promise<TimeseriesRangeRow[] | undefined> {
    const groupBy = range.groupBy ?? [];
    const max = this.maxRows;
    const from = range.from.getTime();
    const to = range.to.getTime() - 1;
    const batchSize = Math.min(KEY_BATCH, Math.max(ROUND_SERIES, Math.floor(max / size)));
    const types: TimeseriesAggregate[] = fn === 'avg' ? ['sum', 'count'] : [fn];
    const merged = types.map(() => new Map<string, TimeseriesRangeRow>());
    const groups = new Set<string>();
    for (let start = 0; start < keys.length; start += batchSize) {
      const read = await Promise.all(
        keys.slice(start, start + batchSize).map(async (key) => {
          const [labels, ...samples] = await Promise.all([
            groupBy.length === 0 ? undefined : this._labelsOf(native, key),
            ...types.map((type) =>
              native.ts.range(key, from, to, {
                COUNT: max + 1,
                ALIGN: 0,
                AGGREGATION: {
                  type: type.toUpperCase() as Uppercase<TimeseriesAggregate>,
                  timeBucket: everyMs,
                },
              }),
            ),
          ]);
          const tags = Object.fromEntries(
            groupBy.map((g) => [g, timeseriesDriverTool.stringOf(labels?.[g])]),
          );
          return { tags, group: JSON.stringify(groupBy.map((g) => tags[g])), samples };
        }),
      );
      for (const { tags, group, samples } of read) {
        if ((samples[0]?.length ?? 0) > max) {
          throw this.tooManyRows('range');
        }
        if ((samples[0]?.length ?? 0) > 0) {
          if (groups.has(group) && (fn === 'first' || fn === 'last')) {
            return undefined;
          }
          groups.add(group);
        }
        for (const [index, type] of types.entries()) {
          const into = merged[index];
          if (into !== undefined) {
            this._merged([{ tags, group, samples: samples[index] ?? [] }], type, into);
            if (into.size > max) {
              throw this.tooManyRows('range');
            }
          }
        }
      }
    }
    const [values, counts] = merged;
    if (values === undefined || counts === undefined) {
      return [...(values?.values() ?? [])];
    }
    return this._averages(values, counts);
  }

  /** The buckets of the sums divided by those of the counts. */
  private _averages(
    sums: ReadonlyMap<string, TimeseriesRangeRow>,
    counts: ReadonlyMap<string, TimeseriesRangeRow>,
  ): TimeseriesRangeRow[] {
    const rows: TimeseriesRangeRow[] = [];
    for (const [key, bucket] of sums) {
      const count = counts.get(key)?.value ?? 0;
      if (count > 0) {
        rows.push({ ...bucket, value: bucket.value / count });
      }
    }
    return this._checked(rows);
  }

  /** The merged buckets of series as rows, checked against `maxRows`. */
  private _mergedRows(
    series: readonly BucketSeries[],
    fn: TimeseriesAggregate,
  ): TimeseriesRangeRow[] {
    return this._checked([...this._merged(series, fn).values()]);
  }

  /**
   * One bucket per group and start: the buckets of the series of a group merged by `fn` (`sum`
   * and `count` add up, `min` and `max` keep theirs; any other only meets one series per group),
   * added to `out` when it is given.
   */
  private _merged(
    series: readonly BucketSeries[],
    fn: TimeseriesAggregate,
    out = new Map<string, TimeseriesRangeRow>(),
  ): Map<string, TimeseriesRangeRow> {
    for (const one of series) {
      for (const sample of one.samples) {
        const key = `${one.group}@${String(sample.timestamp)}`;
        const known = out.get(key);
        const value =
          known === undefined
            ? sample.value
            : fn === 'min'
              ? Math.min(known.value, sample.value)
              : fn === 'max'
                ? Math.max(known.value, sample.value)
                : known.value + sample.value;
        out.set(key, { time: new Date(sample.timestamp), tags: one.tags, value });
      }
    }
    return out;
  }

  /** The rows, when they stay within `maxRows`. */
  private _checked(rows: TimeseriesRangeRow[]): TimeseriesRangeRow[] {
    if (rows.length > this.maxRows) {
      throw this.tooManyRows('range');
    }
    return rows;
  }

  /**
   * The raw samples of the field (`TS.MRANGE`). The samples read
   * stay near `maxRows` in all, however many series match: `TS.QUERYINDEX` counts the series
   * first, each gets an equal share of `maxRows + 1` (`COUNT`), and only a series that filled its
   * share is read again (`TS.RANGE`) with what is left of the limit. When more series match than
   * `maxRows`, one sample each would already pass it: they are read in rounds of `KEY_BATCH`
   * instead (`_fetchEach`), so the limit stops the reading before the rest of the series.
   * @throws {DeveloperError} `leyyo.timeseries.redis.filter-value` (`filterOf`).
   * @throws {TimeseriesTooManyRowsError} when the series hold more than `maxRows` samples in all.
   */
  private async _fetchRaw(
    native: RedisClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const filter = TimeseriesRedis.filterOf(range);
    const from = range.from.getTime();
    const to = range.to.getTime() - 1;
    const max = this.maxRows;
    const keys = await native.ts.queryIndex(filter);
    if (keys.length === 0) {
      return [];
    }
    if (keys.length > max) {
      return this._fetchEach(native, keys, from, to, groupBy);
    }
    const share = Math.ceil((max + 1) / keys.length);
    const series = await native.ts.mRangeWithLabels(from, to, filter, { COUNT: share });
    const read = Object.entries(series).map(([key, s]) => ({
      key,
      labels: s.labels,
      samples: s.samples,
    }));
    let total = read.reduce((sum, s) => sum + s.samples.length, 0);
    for (const s of read) {
      if (total > max) {
        throw this.tooManyRows('range');
      }
      if (s.samples.length < share) {
        continue;
      }
      // The share was full: the series may hold more; read it again within what is left.
      const others = total - s.samples.length;
      s.samples = await native.ts.range(s.key, from, to, { COUNT: max - others + 1 });
      total = others + s.samples.length;
    }
    if (total > max) {
      throw this.tooManyRows('range');
    }
    return read.flatMap((s) => TimeseriesRedis._rowsOf(s.samples, s.labels, groupBy));
  }

  /**
   * The samples of many series, read in rounds of `KEY_BATCH` keys with `TS.RANGE`: in each round
   * every series gets an equal share of what is left of `maxRows + 1`, a series that filled its
   * share is read again with what is left, and the labels (`TS.INFO`, only for `groupBy`) are read
   * for the series that have samples. The rows read never pass `maxRows` by more than one round.
   * @throws {TimeseriesTooManyRowsError} as soon as the series read hold more than `maxRows`.
   */
  private async _fetchEach(
    native: RedisClient,
    keys: readonly string[],
    from: number,
    to: number,
    groupBy: readonly string[],
  ): Promise<TimeseriesRangeRow[]> {
    const max = this.maxRows;
    const rows: TimeseriesRangeRow[] = [];
    for (let start = 0; start < keys.length; start += KEY_BATCH) {
      const batch = keys.slice(start, start + KEY_BATCH);
      const share = Math.max(1, Math.ceil((max - rows.length + 1) / batch.length));
      // node-redis sends the commands of one round together (auto-pipelining).
      const read = await Promise.all(
        batch.map(async (key) => ({
          key,
          samples: await native.ts.range(key, from, to, { COUNT: share }),
        })),
      );
      let total = rows.length + read.reduce((sum, s) => sum + s.samples.length, 0);
      for (const s of read) {
        if (total > max) {
          throw this.tooManyRows('range');
        }
        if (s.samples.length < share) {
          continue;
        }
        const others = total - s.samples.length;
        s.samples = await native.ts.range(s.key, from, to, { COUNT: max - others + 1 });
        total = others + s.samples.length;
      }
      if (total > max) {
        throw this.tooManyRows('range');
      }
      const found = read.filter((s) => s.samples.length > 0);
      const labels = await Promise.all(
        found.map(async (s) => (groupBy.length === 0 ? {} : await this._labelsOf(native, s.key))),
      );
      found.forEach((s, index) => {
        rows.push(...TimeseriesRedis._rowsOf(s.samples, labels[index] ?? {}, groupBy));
      });
    }
    return rows;
  }

  /** The labels of a series (`TS.INFO`), by name. */
  private async _labelsOf(native: RedisClient, key: string): Promise<Record<string, unknown>> {
    const info = await native.ts.info(key);
    return Object.fromEntries(info.labels.map((l) => [l.name, l.value]));
  }

  /** The rows of a series' samples, with the `groupBy` tags of its labels. */
  private static _rowsOf(
    samples: readonly { readonly timestamp: number; readonly value: number }[],
    labels: Readonly<Record<string, unknown>>,
    groupBy: readonly string[],
  ): TimeseriesRangeRow[] {
    const tags = Object.fromEntries(
      groupBy.map((g) => [g, timeseriesDriverTool.stringOf(labels[g])]),
    );
    return samples.map((i) => ({ time: new Date(i.timestamp), value: i.value, tags }));
  }

  protected run<R>(): Promise<TimeseriesResult<R>> {
    // hasQuery is false: the base never calls it.
    return Promise.resolve({ rows: [] });
  }

  /** Reads the record's string key; Redis answers every read with the latest write. */
  protected override async readRecord(
    native: RedisClient,
    key: string,
  ): Promise<string | undefined> {
    const value = await native.sendCommand<string | null>(['GET', this._recordKeyOf(key)]);
    return value ?? undefined;
  }

  /**
   * Writes a record atomically: a create is `SET NX`, which only one taker of a key wins; a change
   * or a removal runs `COMPARE_AND_SET`, a Lua script Redis runs as one command, so no other write
   * comes between its read and its write.
   */
  protected override async writeRecordIf(
    native: RedisClient,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    const name = this._recordKeyOf(key);
    if (expected === undefined) {
      if (next === undefined) {
        return (await native.sendCommand<number>(['EXISTS', name])) === 0;
      }
      return (await native.sendCommand<string | null>(['SET', name, next, 'NX'])) !== null;
    }
    const written = await native.sendCommand<number>([
      'EVAL',
      COMPARE_AND_SET,
      '1',
      name,
      expected,
      ...(next === undefined ? [] : [next]),
    ]);
    return written === 1;
  }

  /**
   * The key of a record, under the prefix of the connection like its cache keys
   * (`{prefix}:leyyo_timeseries_records:{key}`); the series carry no prefix, so the two never meet.
   * @throws {TimeseriesUnavailableError} when the connection is not open.
   */
  private _recordKeyOf(key: string): string {
    return this._prefixed(`${RECORDS}:${key}`, 'record');
  }

  /**
   * A key under the prefix of the connection, like its cache keys.
   * @throws {TimeseriesUnavailableError} when the connection is not open.
   */
  private _prefixed(key: string, op: string): string {
    const connection = this.connection;
    if (connection === undefined) {
      throw new TimeseriesUnavailableError({
        connection: this.name,
        driver: this.tech,
        op,
      });
    }
    return connection.fullKey(key);
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    // The connection is one of `@leyyo/cache-redis`, whose connect fails with an error of the
    // cache; the error of node-redis below it says what happened.
    const isCache =
      e instanceof CacheUnavailableError ||
      e instanceof CacheServerError ||
      e instanceof CacheQuotaError;
    // One classification of node-redis's failures for every driver on Redis (@leyyo/util-redis).
    const cls = redisErrors.classOf<TimeseriesErrorClass>(isCache ? (e.$causes[0] ?? e) : e, {
      authentication: TimeseriesAuthenticationError,
      quota: TimeseriesQuotaError,
      query: TimeseriesQueryError,
      timeout: TimeseriesTimeoutError,
      unavailable: TimeseriesUnavailableError,
    });
    return cls ?? (isCache ? TimeseriesUnavailableError : undefined);
  }

  /** A part of a key with its separators escaped. */
  private static _escapeKey(text: string): string {
    return text.replace(KEY_ESCAPES, (c) => `\\${c}`);
  }

  /** The number Redis stores for a field value. */
}
