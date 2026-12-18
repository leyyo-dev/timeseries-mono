import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  HttpClient,
  HttpClientNetworkError,
  HttpClientResponseTooLargeError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  TimeseriesDatabaseError,
  timeseriesDriverTool,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  type TimeseriesParams,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  type TimeseriesAggregate,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import {
  TimeseriesVictoriaConfig,
  type TimeseriesVictoriaConf,
  type TimeseriesVictoriaOptions,
} from './config/victoria.config.ts';

/**
 * The setup of `TimeseriesVictoria`: `.configure(...)` and `.attach()`; it takes no `.native(...)`.
 */
export class TimeseriesVictoriaSetup extends TimeseriesSetup<
  TimeseriesVictoria,
  TimeseriesVictoriaOptions,
  TimeseriesVictoriaConf
> {}

/** A series of a query's answer, as the Prometheus API gives it. */
export interface VictoriaSeries {
  /** The labels, `__name__` among them. */
  readonly metric: Readonly<Record<string, string>>;
  /** The sample of an instant query: seconds since the epoch and the value as text. */
  readonly value?: readonly [number, string];
  /** The samples of a range query. */
  readonly values?: readonly (readonly [number, string])[];
}

/** The answer of the query API. */
interface QueryAnswer {
  readonly data?: { readonly result?: VictoriaSeries[] };
  /** Set by a cluster (vmselect) whose answer misses the data of a storage node it could not reach. */
  readonly isPartial?: boolean;
}

/**
 * The bytes of a query answer one row of `maxRows` may take: a sample is about 30 bytes of JSON
 * (`[1767225600.123,"12.5"],`), with room for long values.
 */
const BYTES_PER_ROW = 64;

/** The most points of a series one `query_range` gives (`-search.maxPointsPerTimeseries`). */
const MAX_POINTS_PER_SERIES = 30_000;

/** The bytes of a query answer over its rows: the envelope and the labels of its series. */
const BYTES_OF_SERIES = 1024 * 1024;

/**
 * HTTP statuses of the API, by class. A 503 is VictoriaMetrics busy (its concurrency or queue
 * limits, `-search.maxConcurrentRequests`, `-search.maxQueueDuration`): a quota, not a server that
 * cannot be reached, so an optional connection is not marked down by a busy moment. A 502 comes
 * from a proxy in front of it and is a failure of the database; only a connection that cannot be
 * made is unavailable.
 */
const STATUSES: Readonly<Record<number, TimeseriesErrorClass>> = {
  400: TimeseriesQueryError,
  401: TimeseriesAuthenticationError,
  403: TimeseriesAuthenticationError,
  404: TimeseriesQueryError,
  413: TimeseriesQueryError,
  422: TimeseriesQueryError,
  408: TimeseriesTimeoutError,
  429: TimeseriesQuotaError,
  503: TimeseriesQuotaError,
  504: TimeseriesTimeoutError,
};

/** Characters escaped in the line protocol: in measurements, and in keys and tag values. */
const MEASUREMENT_ESCAPES = /[, \\]/g;
const KEY_ESCAPES = /[,= \\]/g;
/** Line breaks: VictoriaMetrics splits the body at them before it reads any escape. */
const LINE_BREAKS = /[\n\r]/;

/**
 * VictoriaMetrics over its HTTP API, through the `HttpClient` of `@leyyo/http`:
 * `TimeseriesVictoria.create().configure(TIMESERIES_VICTORIA_CONFIG).attach()` reads
 * `TIMESERIES_VICTORIA_*`, `.configure({ url })` takes the options; the application attaches an
 * http-client provider (`@leyyo/http-axios`). Points go in the InfluxDB line protocol
 * (`POST /write`): a field becomes the metric `{measurement}_{field}`, the tags its labels. Only
 * numbers are stored: a `boolean` is `1` or `0`, a `bigint` a number, a `string` refused; a line
 * break in the measurement, a tag or a field name is refused.
 * Queries are PromQL / MetricsQL; the parameters are the query arguments of the API (`time`, or
 * `start`, `end` and `step` for a range, which goes to `query_range`), a `Date` as seconds. The
 * rows are the series of the answer.
 * @see Prometheus exposition format
 */
export class TimeseriesVictoria extends TimeseriesBase<
  HttpClient,
  TimeseriesVictoriaOptions,
  TimeseriesVictoriaConf
> {
  /** `range` aggregates in the database (`_fetchBuckets`), except `first` and `last`. */
  protected override readonly hasNativeAggregation: boolean = true;

  /** The setup of a VictoriaMetrics database. */
  static create(name?: string): TimeseriesVictoriaSetup {
    return new TimeseriesVictoriaSetup(
      name,
      (settings, n, _library, hooks) => new TimeseriesVictoria(n, settings, hooks),
      TimeseriesVictoriaConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesVictoriaOptions, TimeseriesVictoriaConf>,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('victoria', name, settings, undefined, hooks);
  }

  /**
   * The line protocol of points, one line each; numbers only.
   * @throws {DeveloperError} `leyyo.timeseries.victoria.not-a-number` for a string field,
   * `leyyo.timeseries.victoria.line-break` for a measurement, a tag or a field name with a line
   * break.
   */
  static linesOf(points: readonly TimeseriesStampedPoint[]): string {
    return points
      .map((p) => {
        TimeseriesVictoria._checkLine(p);
        const tags = Object.entries(p.tags ?? {})
          .map(
            ([k, v]) =>
              `,${TimeseriesVictoria._escape(k, KEY_ESCAPES)}=${TimeseriesVictoria._escape(v, KEY_ESCAPES)}`,
          )
          .join('');
        const fields = Object.entries(p.fields)
          .map(
            ([k, v]) =>
              `${TimeseriesVictoria._escape(k, KEY_ESCAPES)}=${String(
                TimeseriesVictoria._numberOf(v, p.measurement, k),
              )}`,
          )
          .join(',');
        const measurement = TimeseriesVictoria._escape(p.measurement, MEASUREMENT_ESCAPES);
        return `${measurement}${tags} ${fields} ${String(p.time.getTime())}`;
      })
      .join('\n');
  }

  protected async open(): Promise<HttpClient> {
    const { url, timeoutMs, user, password, token, headers, insecure } = this.resolved();
    const tokenProvider =
      this.resolved().tokenProvider ?? (token === undefined ? undefined : () => token);
    const basicAuth =
      this.resolved().basicAuth ??
      (user === undefined || password === undefined ? undefined : { user, password });
    const client = new HttpClient({
      baseUrl: url,
      // A third party: no correlation id, no baggage, credentials only when they are given.
      shouldSendCorrelationId: false,
      shouldPropagate: false,
      shouldSendToken: tokenProvider !== undefined || basicAuth !== undefined,
      // `0` turns off the limit of a call only; a request keeps the provider's limit then.
      ...(timeoutMs === undefined || timeoutMs === 0 ? {} : { timeoutMs }),
      ...(tokenProvider === undefined ? {} : { tokenProvider }),
      ...(basicAuth === undefined ? {} : { basicAuth }),
      ...(headers === undefined ? {} : { headers }),
      // The transport policy decides at construction: https:// off loopback, else the exception.
      ...(insecure === undefined ? {} : { insecure }),
    });
    await this.sendPing(client);
    return client;
  }

  protected shut(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected async sendPing(native: HttpClient): Promise<void> {
    await native.get('health');
  }

  /**
   * @throws {DeveloperError} `leyyo.timeseries.victoria.not-a-number` for a string field,
   * `leyyo.timeseries.victoria.line-break` for a line break in a name or a tag value.
   */
  protected async append(
    native: HttpClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    await native.post('write', TimeseriesVictoria.linesOf(points), {
      query: { precision: 'ms' },
    });
  }

  /**
   * The rows of a range: the raw samples without `aggregate` (`_fetchRaw`), else its buckets,
   * aggregated in the database (`_fetchBuckets`), so `maxRows` counts buckets as on the other
   * drivers. `first` and `last` are bucketed here from the raw samples (a rollup of several series
   * of one `groupBy` group cannot tell which sample came first), and `maxRows` counts those.
   */
  protected async fetch(
    native: HttpClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const aggregate = range.aggregate;
    if (aggregate === undefined) {
      return this._fetchRaw(native, range);
    }
    if (aggregate.fn === 'first' || aggregate.fn === 'last') {
      return timeseriesDriverTool.bucketsOf(
        await this._fetchRaw(native, range),
        aggregate.fn,
        aggregate.everyMs,
      );
    }
    return this._fetchBuckets(native, range, aggregate.fn, aggregate.everyMs);
  }

  /** The raw samples of the metric `{measurement}_{field}`, by a range selector at `to`. */
  private async _fetchRaw(
    native: HttpClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const windowMs = range.to.getTime() - range.from.getTime();
    // The selector takes (time - window, time]: ending 1 ms before `to` gives [from, to).
    const answer = await this._query(
      native,
      'api/v1/query',
      {
        query: `${TimeseriesVictoria._selectorOf(range)}[${String(windowMs)}ms]`,
        time: (range.to.getTime() - 1) / 1000,
        // A range reads points that may have just been written, often of the past; the rollup
        // cache of VictoriaMetrics would keep an earlier answer of the same query.
        nocache: 1,
      },
      'range',
    );
    return (answer?.data?.result ?? []).flatMap((s) => {
      const tags = Object.fromEntries(groupBy.map((g) => [g, s.metric[g] ?? '']));
      return (s.values ?? []).map(([t, v]) => ({
        time: new Date(Math.round(t * 1000)),
        value: Number(v),
        tags,
      }));
    });
  }

  /**
   * The buckets of a range, aggregated by VictoriaMetrics over the series of each `groupBy`
   * group. A rollup at `t` covers `(t - window, t]`, so the epoch bucket `[b, b + everyMs)` is the
   * rollup at `b + everyMs` with `offset 1ms`: the full buckets come from one `query_range` with
   * `step` = `everyMs`; a bucket cut by `from` or `to` from an instant query over its own part.
   */
  private async _fetchBuckets(
    native: HttpClient,
    range: TimeseriesFieldRange,
    fn: Exclude<TimeseriesAggregate, 'first' | 'last'>,
    everyMs: number,
  ): Promise<TimeseriesRangeRow[]> {
    const from = range.from.getTime();
    const to = range.to.getTime();
    // The first full bucket starts at `firstFull`; the last one ends at `lastEnd`.
    const firstFull = Math.ceil(from / everyMs) * everyMs;
    const lastEnd = Math.floor(to / everyMs) * everyMs;
    const reads: Promise<TimeseriesRangeRow[]>[] = [];
    if (from < firstFull) {
      reads.push(
        this._bucketOf(native, range, fn, from, Math.min(firstFull, to), firstFull - everyMs),
      );
    }
    if (lastEnd < to && lastEnd >= firstFull) {
      reads.push(this._bucketOf(native, range, fn, lastEnd, to, lastEnd));
    }
    if (lastEnd > firstFull) {
      reads.push(this._fullBucketsOf(native, range, fn, everyMs, firstFull, lastEnd));
    }
    return (await Promise.all(reads)).flat();
  }

  /**
   * The full buckets of `[firstFull, lastEnd)` by `query_range`, in parts of at most
   * `MAX_POINTS_PER_SERIES` buckets (VictoriaMetrics refuses more points per series), stopping once
   * the rows pass `maxRows`. `latency_offset` is the least VictoriaMetrics takes: by default it
   * repeats the last value into the buckets of the last 30 seconds, which have no points.
   * @throws {TimeseriesTooManyRowsError} when the rows pass `maxRows`.
   */
  private async _fullBucketsOf(
    native: HttpClient,
    range: TimeseriesFieldRange,
    fn: Exclude<TimeseriesAggregate, 'first' | 'last'>,
    everyMs: number,
    firstFull: number,
    lastEnd: number,
  ): Promise<TimeseriesRangeRow[]> {
    const rows: TimeseriesRangeRow[] = [];
    const query = TimeseriesVictoria._rollupOf(range, fn, `[${String(everyMs)}ms] offset 1ms`);
    for (
      let first = firstFull + everyMs;
      first <= lastEnd;
      first += MAX_POINTS_PER_SERIES * everyMs
    ) {
      const last = Math.min(lastEnd, first + (MAX_POINTS_PER_SERIES - 1) * everyMs);
      const answer = await this._query(
        native,
        'api/v1/query_range',
        {
          query,
          start: first / 1000,
          end: last / 1000,
          step: `${String(everyMs)}ms`,
          nocache: 1,
          latency_offset: '1ms',
        },
        'range',
      );
      for (const series of answer?.data?.result ?? []) {
        for (const [t, v] of series.values ?? []) {
          rows.push(TimeseriesVictoria._rowOf(range, series, Math.round(t * 1000) - everyMs, v));
        }
      }
      if (rows.length > this.maxRows) {
        throw this.tooManyRows('range');
      }
    }
    return rows;
  }

  /** The bucket at `bucket` of the part `[start, end)` of a range, by an instant query at its end. */
  private async _bucketOf(
    native: HttpClient,
    range: TimeseriesFieldRange,
    fn: Exclude<TimeseriesAggregate, 'first' | 'last'>,
    start: number,
    end: number,
    bucket: number,
  ): Promise<TimeseriesRangeRow[]> {
    const answer = await this._query(
      native,
      'api/v1/query',
      {
        query: TimeseriesVictoria._rollupOf(range, fn, `[${String(end - start)}ms]`),
        time: (end - 1) / 1000,
        nocache: 1,
      },
      'range',
    );
    return (answer?.data?.result ?? []).flatMap((s) =>
      s.value === undefined ? [] : [TimeseriesVictoria._rowOf(range, s, bucket, s.value[1])],
    );
  }

  /** The row of a bucket of a series of the answer, with its `groupBy` tags. */
  private static _rowOf(
    range: TimeseriesFieldRange,
    series: VictoriaSeries,
    bucket: number,
    value: string,
  ): TimeseriesRangeRow {
    const tags = Object.fromEntries((range.groupBy ?? []).map((g) => [g, series.metric[g] ?? '']));
    return { time: new Date(bucket), value: Number(value), tags };
  }

  /** The series selector of a range: the metric `{measurement}_{field}` and the `where` tags. */
  private static _selectorOf(range: TimeseriesFieldRange): string {
    const matchers = [
      `__name__="${label(`${range.measurement}_${range.field}`)}"`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => `${k}="${label(v)}"`),
    ];
    return `{${matchers.join(',')}}`;
  }

  /**
   * The MetricsQL of a function over the window `window` (`[5000ms] offset 1ms`), the series of a
   * `groupBy` group merged: sums and counts add up, `min` and `max` take theirs, `avg` divides the
   * sum of the group by its count (never an average of averages).
   */
  private static _rollupOf(
    range: TimeseriesFieldRange,
    fn: Exclude<TimeseriesAggregate, 'first' | 'last'>,
    window: string,
  ): string {
    const by = `by (${(range.groupBy ?? []).join(', ')})`;
    const of = (rollup: string) => `${rollup}(${TimeseriesVictoria._selectorOf(range)}${window})`;
    switch (fn) {
      case 'avg':
        return `sum ${by} (${of('sum_over_time')}) / sum ${by} (${of('count_over_time')})`;
      case 'min':
        return `min ${by} (${of('min_over_time')})`;
      case 'max':
        return `max ${by} (${of('max_over_time')})`;
      case 'sum':
        return `sum ${by} (${of('sum_over_time')})`;
      case 'count':
        return `sum ${by} (${of('count_over_time')})`;
    }
  }

  protected async run<R>(
    native: HttpClient,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    if (params !== undefined && Array.isArray(params)) {
      throw new DeveloperError(
        'leyyo.timeseries.victoria.positional-params',
        'VictoriaMetrics takes the query arguments (time, start, end, step) as an object',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A MetricsQL query has no bound parameters; the arguments of the query API (time, start, end, step) go by name.',
          fix: "Pass the arguments as an object: query('avg(cpu_usage)', { time: new Date() }), or query(text, { start, end, step: '1m' }) for a range.",
        },
      );
    }
    const args: Record<string, string | number> = { query: text };
    for (const [key, value] of Object.entries(params ?? {})) {
      args[key] = value instanceof Date ? value.getTime() / 1000 : String(value);
    }
    const path = 'start' in args ? 'api/v1/query_range' : 'api/v1/query';
    const answer = await this._query(native, path, args, 'query');
    return { rows: (answer?.data?.result ?? []) as R[] };
  }

  /**
   * Asks the query API, reading at most the bytes `maxRows` rows take (`BYTES_PER_ROW` each, over
   * `BYTES_OF_SERIES`): the answer comes as one JSON document, so its size is bounded while it is
   * read, before its rows can be counted; reading stops at the limit. A partial answer of a
   * cluster is never given as a whole one.
   * @throws {TimeseriesTooManyRowsError} when the answer is longer than that.
   * @throws {TimeseriesDatabaseError} with `isPartial` for an answer that misses data.
   */
  private async _query(
    native: HttpClient,
    path: string,
    query: Readonly<Record<string, string | number>>,
    op: string,
  ): Promise<QueryAnswer | undefined> {
    // A cluster answers without the data of a storage node it cannot reach (`isPartial`); asked
    // not to, it fails instead. A query that allows it (`deny_partial_response: 0`) keeps it.
    const args = { deny_partial_response: 1, ...query };
    let answer: QueryAnswer | undefined;
    try {
      const response = await native.get<QueryAnswer | undefined>(path, {
        query: args,
        maxResponseBytes: BYTES_OF_SERIES + this.maxRows * BYTES_PER_ROW,
      });
      answer = response.body;
    } catch (e) {
      if (e instanceof HttpClientResponseTooLargeError) {
        throw this.tooManyRows(op);
      }
      throw e;
    }
    if (answer?.isPartial === true && String(args.deny_partial_response) !== '0') {
      throw new TimeseriesDatabaseError({
        connection: this.name,
        driver: this.tech,
        op,
        isPartial: true,
      });
    }
    return answer;
  }

  /**
   * VictoriaMetrics keeps one retention for the whole server (`-retentionPeriod`, a flag of its
   * start) and downsamples only in its enterprise edition (`-downsampling.period`, a flag too):
   * nothing a migration can set over the API (decided 2026-11-20 and 2026-12-16).
   */
  protected override policyRefusal(kind: 'retention' | 'downsampling'): {
    readonly hint: string;
    readonly fix: string;
  } {
    return kind === 'retention'
      ? {
          hint: 'VictoriaMetrics keeps one retention for all its series, the -retentionPeriod flag of the server; its API has no retention per measurement.',
          fix: 'Set -retentionPeriod (e.g. -retentionPeriod=90d) where the server starts (its container args or Helm values), and drop the retention step of this connection.\nFor a retention per measurement, keep those points in a driver that has one (TimeseriesRedis, TimeseriesPostgres on TimescaleDB, TimeseriesQuest, TimeseriesMongo).',
        }
      : {
          hint: 'VictoriaMetrics downsamples only in its enterprise edition, with the -downsampling.period flag of the server; its API has no downsampling rule.',
          fix: 'Set -downsampling.period (e.g. -downsampling.period=30d:5m) where an enterprise server starts, or aggregate when reading (range with aggregate, MetricsQL rollups), and drop the downsampling step of this connection.',
        };
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError) {
      return TimeseriesTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return TimeseriesUnavailableError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const status = e.params['status'];
    // Any other error status of the API is a failure of the database.
    return typeof status === 'number' ? (STATUSES[status] ?? TimeseriesDatabaseError) : undefined;
  }

  /**
   * Refuses a point whose measurement, tag names, tag values or field names hold a line break: the
   * rest of the text would be read as another point, in a series of its own choosing.
   * @throws {DeveloperError} `leyyo.timeseries.victoria.line-break`.
   */
  private static _checkLine(point: TimeseriesStampedPoint): void {
    const texts = [
      point.measurement,
      ...Object.entries(point.tags ?? {}).flat(),
      ...Object.keys(point.fields),
    ];
    if (texts.some((t) => LINE_BREAKS.test(t))) {
      throw new DeveloperError(
        'leyyo.timeseries.victoria.line-break',
        'A point for VictoriaMetrics has a line break in its measurement, a tag or a field name',
        {
          measurement: point.measurement,
          hint: 'Points go in the line protocol, one per line; VictoriaMetrics splits the body at every line break before it reads escapes, so the rest would become another point.',
          fix: 'Remove line breaks (\\n, \\r) from the measurement, the tag names, the tag values and the field names before write(...), or refuse such input where it enters the application.',
        },
      );
    }
  }

  /** A name or a tag value, escaped for the line protocol. */
  private static _escape(text: string, pattern: RegExp): string {
    return text.replace(pattern, (c) => `\\${c}`);
  }

  /**
   * The number VictoriaMetrics stores for a field value.
   * @throws {DeveloperError} `leyyo.timeseries.victoria.not-a-number` for a string.
   */
  private static _numberOf(value: unknown, measurement: string, field: string): number {
    const number = timeseriesDriverTool.toNumber(value);
    if (number === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.victoria.not-a-number',
        `VictoriaMetrics stores only numbers; the string field ${field} cannot be written`,
        {
          measurement,
          field,
          hint: 'VictoriaMetrics keeps one number per time; it has no room for text.',
          fix: `Write field ${field} as a number, a bigint or a boolean (stored as 1 or 0).\nKeep text as a tag instead ({ tags: { status } }), or store text values with a driver that has string fields (TimeseriesInflux, TimeseriesPostgres).`,
        },
      );
    }
    return number;
  }
}

/** A label value quoted for PromQL: backslashes and double quotes escaped. */
function label(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}
