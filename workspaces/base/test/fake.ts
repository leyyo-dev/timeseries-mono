import type { HookSet } from '@leyyo/core';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  type TimeseriesOptions,
  type TimeseriesParams,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  type TimeseriesRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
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

/** The kinds of errors of the fake library, by which the fake maps them. */
export type FakeErrorKind = 'query' | 'quota' | 'unavailable' | 'auth' | 'timeout' | 'other';

/** An error of the fake library: a native error with the kind the fake maps it by. */
export type FakeLibraryError = Error & { readonly kind: FakeErrorKind };

/** An error of the fake library, as the library would throw it. */
export function fakeLibraryError(kind: FakeErrorKind, message = ''): FakeLibraryError {
  return Object.assign(new Error(message), { kind });
}

/** The error classes of the kinds of the fake library; `other` has none. */
const CLASSES: Readonly<Record<string, TimeseriesErrorClass>> = {
  query: TimeseriesQueryError,
  quota: TimeseriesQuotaError,
  unavailable: TimeseriesUnavailableError,
  auth: TimeseriesAuthenticationError,
  timeout: TimeseriesTimeoutError,
};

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
  /** When set, `shut` fails with it. */
  failClose: Error | undefined;
  /** When set, the open client's server does not answer, as after a network cut or a restart. */
  isDropped = false;
  /** When set, `append` waits for it. */
  appendGate: Promise<void> | undefined;
  /** The operations `callTimedOut` was told of. */
  readonly timedOut: string[] = [];
  /** When set, `open` waits for it, so a test can start several calls during one open. */
  openGate: Promise<void> | undefined;
  /** Every client `open` gave, in order. */
  readonly opened: FakeClient[] = [];
  /** How many times `open` ran. */
  opens = 0;
  override readonly hasQuery: boolean;

  static create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new FakeTimeseries(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<FakeOptions, FakeOptions>,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('fake', name, settings, undefined, hooks);
    this.hasQuery = ('options' in settings ? settings.options.hasQuery : undefined) ?? true;
  }

  /** The options of the connection, for the tests. */
  get options(): FakeOptions {
    return this.resolved();
  }

  protected async open(): Promise<FakeClient> {
    this.opens += 1;
    await this.openGate;
    if (this.failOpen !== undefined) {
      throw this.failOpen;
    }
    const client: FakeClient = { calls: [], batches: [], ranges: [], rows: [], isClosed: false };
    this.opened.push(client);
    return client;
  }

  protected shut(native: FakeClient): Promise<void> {
    if (this.failClose !== undefined) {
      return Promise.reject(this.failClose);
    }
    native.isClosed = true;
    return Promise.resolve();
  }

  protected override callTimedOut(op: string): void {
    this.timedOut.push(op);
  }

  protected sendPing(): Promise<void> {
    return this.isDropped
      ? Promise.reject(fakeLibraryError('unavailable', 'dropped'))
      : Promise.resolve();
  }

  protected async append(
    native: FakeClient,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    native.batches.push(points);
    await this.appendGate;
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
    const kind = e instanceof Error ? (e as { kind?: unknown }).kind : undefined;
    return typeof kind === 'string' ? CLASSES[kind] : undefined;
  }

  /** Gives or throws what the test set for the next call. */
  private _next(native: FakeClient, fallback: unknown): Promise<unknown> {
    if (this.isDropped) {
      return Promise.reject(fakeLibraryError('unavailable', 'dropped'));
    }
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
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new OtherTimeseries(n, settings, hooks),
      undefined,
    );
  }
}
