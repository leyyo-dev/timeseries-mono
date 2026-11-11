import {
  TimeseriesBase,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesParams,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesOptions,
  type TimeseriesSettings,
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
  readonly kind: 'query' | 'quota' | 'unavailable' | 'other';

  constructor(kind: 'query' | 'quota' | 'unavailable' | 'other', message = '') {
    super(message);
    this.kind = kind;
  }
}

/** The options of the fake driver. */
export interface FakeOptions extends TimeseriesOptions {
  readonly hasQuery?: boolean | undefined;
}

/** The setup of `FakeTimeseries`: `.configure(...)` with its options only. */
export class FakeSetup extends TimeseriesSetup<FakeTimeseries, FakeOptions> {}

/** A time series driver over the fake client, for the tests of the base. */
export class FakeTimeseries extends TimeseriesBase<FakeClient, FakeOptions> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  override readonly hasQuery: boolean;

  static create(name?: string): FakeSetup {
    return new FakeSetup(name, (settings, n) => new FakeTimeseries(n, settings), undefined);
  }

  protected constructor(name: string, settings: TimeseriesSettings<FakeOptions, FakeOptions>) {
    super('fake', name, settings);
    this.hasQuery = ('options' in settings ? settings.options.hasQuery : undefined) ?? true;
  }

  /** The options of the connection, for the tests. */
  get options(): FakeOptions {
    return this.resolved();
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
        : e.kind === 'unavailable'
          ? TimeseriesUnavailableError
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
    return new FakeSetup(name, (settings, n) => new OtherTimeseries(n, settings), undefined);
  }
}
