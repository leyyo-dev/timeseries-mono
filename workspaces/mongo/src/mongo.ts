import { container, DeveloperError, Token } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { MongoStore, type mongodb } from '@leyyo/document-mongodb';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabase,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesSetup,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
  type TimeseriesResult,
  type TimeseriesSetupOptions,
  type TimeseriesStampedPoint,
} from '@leyyo/timeseries';

/** The options of `.mongo(...)`. */
export interface MongoTimeseriesOptions {
  /** The field of the time in every document; `time` when missing. */
  readonly timeField?: string;
  /** The field of the tags in every document; `tags` when missing. */
  readonly metaField?: string;
}

/** Options a MongoDB time series setup collects, by setup method. */
export interface MongoTimeseriesSetupOptions extends TimeseriesSetupOptions {
  readonly store?: string | Token<MongoStore> | MongoStore;
  readonly mongo?: MongoTimeseriesOptions;
}

/**
 * The setup of `MongoTimeseries`: `.store(...)`, `.mongo(...)`, `.timeseries(...)`, `.attach()`;
 * all optional.
 */
export class MongoTimeseriesSetup extends TimeseriesSetup<
  MongoTimeseries,
  MongoTimeseriesSetupOptions
> {
  /**
   * The store of `@leyyo/document-mongodb` it works on, by its name, a DI token or itself
   * (`prv.6.3`); `default` when left out.
   */
  store(store: string | Token<MongoStore> | MongoStore): this {
    return this.set('store', store);
  }

  /** How points become documents. */
  mongo(options: MongoTimeseriesOptions): this {
    return this.set('mongo', options);
  }
}

/** The options of `createMeasurement`, passed to MongoDB's `timeseries` options. */
export interface MongoMeasurementOptions {
  /** How far apart the points of a series usually are; MongoDB's default when missing. */
  readonly granularity?: 'seconds' | 'minutes' | 'hours';
  /** How long the points stay, in seconds; for ever when missing. */
  readonly expireAfterSeconds?: number;
}

/** MongoDB's error codes, by class. */
const CODES: Readonly<Record<number, TimeseriesErrorClass>> = {
  2: TimeseriesQueryError, // BadValue
  13: TimeseriesAuthenticationError, // Unauthorized
  14: TimeseriesQueryError, // TypeMismatch
  18: TimeseriesAuthenticationError, // AuthenticationFailed
  26: TimeseriesQueryError, // NamespaceNotFound
  48: TimeseriesQueryError, // NamespaceExists
  50: TimeseriesUnavailableError, // MaxTimeMSExpired
  121: TimeseriesQueryError, // DocumentValidationFailure
  91: TimeseriesUnavailableError, // ShutdownInProgress
  189: TimeseriesUnavailableError, // PrimarySteppedDown
  10107: TimeseriesUnavailableError, // NotWritablePrimary
};

/** Names of the driver's errors for a connection that broke or could not be made. */
const CONNECTION_ERRORS = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoTopologyClosedError',
  'MongoNotConnectedError',
  'MongoPoolClosedError',
]);

/**
 * Time series in MongoDB's time series collections, over a store of `@leyyo/document-mongodb`:
 * `MongoTimeseries.create('metrics').store('main').attach()`. A point is a document of the
 * collection named by its measurement: the time in `time`, the tags in `tags`, every field at the
 * top. A missing collection would be created by MongoDB as a plain one, so the application
 * creates them first, with `createMeasurement('cpu')` or its own command. There are no text
 * queries; reads go through `native` (the `Db`), e.g. an aggregation with `$match` and
 * `$dateTrunc`. The store belongs to its own host: closing this connection leaves it open.
 */
export class MongoTimeseries extends TimeseriesDatabase<mongodb.Db> {
  override readonly hasQuery: boolean = false;
  private readonly _store: string | Token<MongoStore> | MongoStore | undefined;
  private readonly _timeField: string;
  private readonly _metaField: string;

  /** The setup of a MongoDB time series connection. */
  static create(name?: string): MongoTimeseriesSetup {
    return new MongoTimeseriesSetup(name, (o, n) => new MongoTimeseries(n, o), []);
  }

  protected constructor(name: string | undefined, options: Readonly<MongoTimeseriesSetupOptions>) {
    super('mongo', name, options.timeseries);
    this._store = options.store;
    this._timeField = options.mongo?.timeField ?? 'time';
    this._metaField = options.mongo?.metaField ?? 'tags';
  }

  /**
   * Creates the time series collection of a measurement, with the time and tag fields of this
   * connection; nothing when it exists.
   * @throws {TimeseriesUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the driver's error.
   */
  async createMeasurement(measurement: string, options?: MongoMeasurementOptions): Promise<void> {
    if (!this.isConnected) {
      throw new TimeseriesUnavailableError({ database: this.name, op: 'create' });
    }
    const db = this.native;
    try {
      const found = await db.listCollections({ name: measurement }, { nameOnly: true }).toArray();
      if (found.length > 0) {
        return;
      }
      await db.createCollection(measurement, {
        timeseries: {
          timeField: this._timeField,
          metaField: this._metaField,
          ...(options?.granularity === undefined ? {} : { granularity: options.granularity }),
        },
        ...(options?.expireAfterSeconds === undefined
          ? {}
          : { expireAfterSeconds: options.expireAfterSeconds }),
      });
    } catch (e) {
      throw this.mapError(e, 'create');
    }
  }

  /**
   * Resolves the store and opens it when it is not.
   * @throws {DeveloperError} `leyyo.document.not-found`,
   * `leyyo.timeseries.mongo.not-a-mongo-store` for a store of another driver.
   */
  protected async open(): Promise<mongodb.Db> {
    const store = this._resolve();
    try {
      await store.connect();
    } catch (e) {
      throw this._fromStore(e);
    }
    return store.connected.db;
  }

  protected shut(): Promise<void> {
    return Promise.resolve();
  }

  protected async sendPing(native: mongodb.Db): Promise<void> {
    await native.command({ ping: 1 });
  }

  protected async append(
    native: mongodb.Db,
    points: readonly TimeseriesStampedPoint[],
  ): Promise<void> {
    const byMeasurement = new Map<string, mongodb.Document[]>();
    for (const point of points) {
      const docs = byMeasurement.get(point.measurement) ?? [];
      docs.push({
        ...point.fields,
        [this._metaField]: { ...point.tags },
        [this._timeField]: point.time,
      });
      byMeasurement.set(point.measurement, docs);
    }
    for (const [measurement, docs] of byMeasurement) {
      await native.collection(measurement).insertMany(docs, { ordered: false });
    }
  }

  protected run<R>(): Promise<TimeseriesResult<R>> {
    // hasQuery is false: the base never calls it.
    return Promise.resolve({ rows: [] });
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    if (CONNECTION_ERRORS.has(e.name)) {
      return TimeseriesUnavailableError;
    }
    return 'code' in e && typeof e.code === 'number' ? CODES[e.code] : undefined;
  }

  /** An error of the store's own `connect`, as a class of this package. */
  private _fromStore(e: unknown): unknown {
    if (e instanceof DeveloperError) {
      return e;
    }
    const cls = e instanceof DocumentUnavailableError ? TimeseriesUnavailableError : undefined;
    return (cls ?? TimeseriesDatabaseError).from(e, { database: this.name, op: 'connect' });
  }

  private _resolve(): MongoStore {
    const given = this._store;
    const value: unknown =
      given === undefined || typeof given === 'string'
        ? documents.get(given)
        : given instanceof Token
          ? container.get(given)
          : given;
    if (!(value instanceof MongoStore)) {
      throw new DeveloperError(
        'leyyo.timeseries.mongo.not-a-mongo-store',
        'Only a store of @leyyo/document-mongodb can carry the time series',
        {
          database: this.name,
          ...(typeof given === 'string' ? { store: given } : {}),
          ...(given instanceof Token ? { token: given.toString() } : {}),
        },
      );
    }
    return value;
  }
}
