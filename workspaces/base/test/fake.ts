import {
  TimeseriesDatabase,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesSetup,
  type TimeseriesErrorClass,
  type TimeseriesParams,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { text: string; params?: TimeseriesParams }[];
  readonly batches: (readonly TimeseriesStampedPoint[])[];
  readonly ranges: TimeseriesRange[];
  rows: TimeseriesRangeRow[];
  next?: TimeseriesResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** An error of the fake library, with the kind the fake maps it by. */
export class FakeLibraryError extends Error {
  readonly kind: 'query' | 'quota' | 'other';

  constructor(kind: 'query' | 'quota' | 'other', message = '') {
    super(message);
    this.kind = kind;
  }
}

/** The options of the fake driver's own method. */
export interface FakeOptions {
  readonly hasQuery?: boolean;
}

/** Options a fake setup collects, by setup method. */
export interface FakeSetupOptions extends TimeseriesSetupOptions {
  readonly fake?: FakeOptions;
  readonly other?: FakeOptions;
}

/** The setup of `FakeTimeseries`: `.fake(...)` or `.other(...)`, never both. */
export class FakeSetup extends TimeseriesSetup<FakeTimeseries, FakeSetupOptions> {
  /** The fake's own options. */
  fake(options: FakeOptions): this {
    return this.set('fake', options);
  }

  /** The fake's second mode. */
  other(options: FakeOptions): this {
    return this.set('other', options);
  }
}

/** A time series driver over the fake client, for the tests of the base. */
export class FakeTimeseries extends TimeseriesDatabase<FakeClient> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  /** The options the setup collected. */
  readonly options: Readonly<FakeSetupOptions>;
  override readonly hasQuery: boolean;

  static create(name?: string): FakeSetup {
    return new FakeSetup(name, (o, n) => new FakeTimeseries(n, o), ['fake', 'other']);
  }

  protected constructor(name: string | undefined, options: Readonly<FakeSetupOptions>) {
    super('fake', name, options.timeseries);
    this.options = options;
    this.hasQuery = (options.fake ?? options.other)?.hasQuery ?? true;
  }

  protected open(): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      return Promise.reject(this.failOpen);
    }
    return Promise.resolve({ calls: [], batches: [], ranges: [], rows: [], isClosed: false });
  }

  protected shut(native: FakeClient): Promise<void> {
    native.isClosed = true;
    return Promise.resolve();
  }

  protected sendPing(): Promise<void> {
    return Promise.resolve();
  }

  protected async append(
    native: FakeClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    native.batches.push(points);
    await this._next(native, undefined);
  }

  protected async fetch(native: FakeClient, range: TimeseriesRange): Promise<TimeseriesRangeRow[]> {
    native.ranges.push(range);
    await this._next(native, undefined);
    return native.rows;
  }

  protected run<R>(
    native: FakeClient,
    text: string,
    params?: TimeseriesParams,
  ): Promise<TimeseriesResult<R>> {
    native.calls.push(params === undefined ? { text } : { text, params });
    return this._next(native, { rows: [] }) as Promise<TimeseriesResult<R>>;
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (!(e instanceof FakeLibraryError)) {
      return undefined;
    }
    return e.kind === 'query'
      ? TimeseriesQueryError
      : e.kind === 'quota'
        ? TimeseriesQuotaError
        : undefined;
  }

  /** Gives or throws what the test set for the next call. */
  private _next(native: FakeClient, fallback: unknown): Promise<unknown> {
    const next = native.next;
    native.next = undefined;
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return Promise.resolve(next ?? fallback);
  }
}

/** Another driver class, for the class checks of the pool. */
export class OtherTimeseries extends FakeTimeseries {
  static override create(name?: string): FakeSetup {
    return new FakeSetup(name, (o, n) => new OtherTimeseries(n, o), ['fake', 'other']);
  }
}

/** A driver whose methods all have defaults: nothing is required. */
export class LooseTimeseries extends FakeTimeseries {
  static override create(name?: string): FakeSetup {
    return new FakeSetup(name, (o, n) => new LooseTimeseries(n, o), []);
  }
}
