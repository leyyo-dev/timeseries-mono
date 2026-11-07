import { BaseError, DeveloperError } from '@leyyo/core';
import {
  HttpClient,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  type BasicAuthProvider,
  type BasicCredentials,
  type TokenProvider,
} from '@leyyo/http';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabase,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesParams,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';

/** The options of `.victoria(...)`. */
export interface VictoriaOptions {
  /** The address of single-node VictoriaMetrics or of vminsert/vmselect behind one URL. */
  readonly url: string;
  /** How long a request may take; the provider's default when missing. */
  readonly timeoutMs?: number;
  /** Gives the bearer token of every request (vmauth); or `basicAuth`. */
  readonly tokenProvider?: TokenProvider;
  /** The user and password of Basic auth (`-httpAuth.*`, vmauth), or a function giving them. */
  readonly basicAuth?: BasicCredentials | BasicAuthProvider;
  /** Headers of every request; never `Authorization`. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Options a VictoriaMetrics setup collects, by setup method. */
export interface VictoriaSetupOptions extends TimeseriesSetupOptions {
  readonly victoria?: VictoriaOptions;
}

/** The setup of `VictoriaTimeseries`: `.victoria(...)`, `.timeseries(...)`, `.attach()`. */
export class VictoriaSetup extends TimeseriesSetup<VictoriaTimeseries, VictoriaSetupOptions> {
  /** Where VictoriaMetrics is and how to reach it; required. */
  victoria(options: VictoriaOptions): this {
    return this.set('victoria', options);
  }
}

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
}

/** HTTP statuses of the API, by class. */
const STATUSES: Readonly<Record<number, TimeseriesErrorClass>> = {
  400: TimeseriesQueryError,
  401: TimeseriesAuthenticationError,
  403: TimeseriesAuthenticationError,
  404: TimeseriesQueryError,
  413: TimeseriesQueryError,
  422: TimeseriesQueryError,
  429: TimeseriesQuotaError,
  502: TimeseriesUnavailableError,
  503: TimeseriesUnavailableError,
  504: TimeseriesUnavailableError,
};

/** Characters escaped in the line protocol: in measurements, and in keys and tag values. */
const MEASUREMENT_ESCAPES = /[, \\]/g;
const KEY_ESCAPES = /[,= \\]/g;

/**
 * VictoriaMetrics over its HTTP API, through the `HttpClient` of `@leyyo/http`:
 * `VictoriaTimeseries.create('metrics').victoria({ url }).attach()`; the application attaches an
 * http-client provider (`@leyyo/http-axios`). Points go in the InfluxDB line protocol
 * (`POST /write`): a field becomes the metric `{measurement}_{field}`, the tags its labels. Only
 * numbers are stored: a `boolean` is `1` or `0`, a `bigint` a number, a `string` refused.
 * Queries are PromQL / MetricsQL; the parameters are the query arguments of the API (`time`, or
 * `start`, `end` and `step` for a range, which goes to `query_range`), a `Date` as seconds. The
 * rows are the series of the answer.
 */
export class VictoriaTimeseries extends TimeseriesDatabase<HttpClient> {
  private readonly _options: VictoriaOptions;

  /** The setup of a VictoriaMetrics database. */
  static create(name?: string): VictoriaSetup {
    return new VictoriaSetup(name, (o, n) => new VictoriaTimeseries(n, o), ['victoria']);
  }

  protected constructor(name: string | undefined, options: Readonly<VictoriaSetupOptions>) {
    super('victoria', name, options.timeseries);
    // attach() checks that .victoria(...) was called.
    this._options = options.victoria ?? { url: '' };
  }

  /** The line protocol of points, one line each; numbers only. */
  static linesOf(points: readonly TimeseriesStampedPoint[]): string {
    return points
      .map((p) => {
        const tags = Object.entries(p.tags ?? {})
          .map(
            ([k, v]) =>
              `,${VictoriaTimeseries._escape(k, KEY_ESCAPES)}=${VictoriaTimeseries._escape(v, KEY_ESCAPES)}`,
          )
          .join('');
        const fields = Object.entries(p.fields)
          .map(
            ([k, v]) =>
              `${VictoriaTimeseries._escape(k, KEY_ESCAPES)}=${String(VictoriaTimeseries._numberOf(v, p.measurement, k))}`,
          )
          .join(',');
        const measurement = VictoriaTimeseries._escape(p.measurement, MEASUREMENT_ESCAPES);
        return `${measurement}${tags} ${fields} ${String(p.time.getTime())}`;
      })
      .join('\n');
  }

  protected async open(): Promise<HttpClient> {
    const { url, timeoutMs, tokenProvider, basicAuth, headers } = this._options;
    const client = new HttpClient({
      baseUrl: url,
      // A third party: no correlation id, no baggage, credentials only when they are given.
      shouldSendCorrelationId: false,
      shouldPropagate: false,
      shouldSendToken: tokenProvider !== undefined || basicAuth !== undefined,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(tokenProvider === undefined ? {} : { tokenProvider }),
      ...(basicAuth === undefined ? {} : { basicAuth }),
      ...(headers === undefined ? {} : { headers }),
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

  /** @throws {DeveloperError} `leyyo.timeseries.victoria.not-a-number` for a string field. */
  protected async append(
    native: HttpClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    await native.post('write', VictoriaTimeseries.linesOf(points), {
      query: { precision: 'ms' },
    });
  }

  /**
   * The raw samples of the metric `{measurement}_{field}`, by a range selector at the end of the
   * range; the base aggregates them.
   */
  protected async fetch(native: HttpClient, range: TimeseriesRange): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const matchers = [
      `__name__="${label(`${range.measurement}_${range.field}`)}"`,
      ...Object.entries(range.where ?? {}).map(([k, v]) => `${k}="${label(v)}"`),
    ];
    const windowMs = range.to.getTime() - range.from.getTime();
    // The selector takes (time - window, time]: ending 1 ms before `to` gives [from, to).
    const response = await native.get<QueryAnswer | undefined>('api/v1/query', {
      query: {
        query: `{${matchers.join(',')}}[${String(windowMs)}ms]`,
        time: (range.to.getTime() - 1) / 1000,
      },
    });
    return (response.body?.data?.result ?? []).flatMap((s) => {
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
        { database: this.name },
      );
    }
    const args: Record<string, string | number> = { query: text };
    for (const [key, value] of Object.entries(params ?? {})) {
      args[key] = value instanceof Date ? value.getTime() / 1000 : String(value);
    }
    const path = 'start' in args ? 'api/v1/query_range' : 'api/v1/query';
    const response = await native.get<QueryAnswer | undefined>(path, { query: args });
    return { rows: (response.body?.data?.result ?? []) as R[] };
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientNetworkError) {
      return TimeseriesUnavailableError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const status = e.params['status'];
    // Any other error status of the API is a failure of the database.
    return typeof status === 'number' ? (STATUSES[status] ?? TimeseriesDatabaseError) : undefined;
  }

  /** A name or a tag value, escaped for the line protocol. */
  private static _escape(text: string, pattern: RegExp): string {
    return text.replace(pattern, (c) => `\\${c}`);
  }

  /**
   * The number VictoriaMetrics stores for a field value.
   * @throws {DeveloperError} `leyyo.timeseries.victoria.not-a-number`.
   */
  private static _numberOf(value: unknown, measurement: string, field: string): number {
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
      'leyyo.timeseries.victoria.not-a-number',
      'VictoriaMetrics stores only numbers; a string field cannot be written',
      { measurement, field },
    );
  }
}

/** A label value quoted for PromQL: backslashes and double quotes escaped. */
function label(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}
