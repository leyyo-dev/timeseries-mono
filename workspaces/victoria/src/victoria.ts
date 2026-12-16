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
   * The raw samples of the metric `{measurement}_{field}`, by a range selector at the end of the
   * range; the base aggregates them.
   */
  protected async fetch(
    native: HttpClient,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const matchers = [
      `__name__="${label(`${range.measurement}_${range.field}`)}"`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => `${k}="${label(v)}"`),
    ];
    const windowMs = range.to.getTime() - range.from.getTime();
    // The selector takes (time - window, time]: ending 1 ms before `to` gives [from, to).
    const answer = await this._query(
      native,
      'api/v1/query',
      {
        query: `{${matchers.join(',')}}[${String(windowMs)}ms]`,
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
