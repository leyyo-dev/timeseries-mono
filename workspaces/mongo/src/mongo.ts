import { DeveloperError, type HookSet } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import {
  DocumentMongodb,
  type DocumentMongodbOptions,
  type DocumentMongodbSetup,
} from '@leyyo/document-mongodb';
import type { mongodb } from '@leyyo/document-mongodb/sdk';
import {
  TimeseriesAuthenticationError,
  TimeseriesBase,
  TimeseriesDatabaseError,
  timeseriesDriverTool,
  type TimeseriesErrorClass,
  type TimeseriesHook,
  TimeseriesQueryError,
  type TimeseriesFieldRange,
  type TimeseriesRangeRow,
  type TimeseriesResult,
  type TimeseriesRetention,
  type TimeseriesSettings,
  TimeseriesSetup,
  type TimeseriesStampedPoint,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { TimeseriesMongoConfig, type TimeseriesMongoOptions } from './config/mongo.config.ts';

/** The library's own options of `.native(...)`: those of the MongoDB client. */
export type TimeseriesMongoNative = Parameters<DocumentMongodbSetup['native']>[0];

/**
 * The setup of `TimeseriesMongo`: `.configure(...)`, `.native(...)` with the options of the MongoDB
 * client for a connection of its own, `.attach()`.
 */
export class TimeseriesMongoSetup extends TimeseriesSetup<
  TimeseriesMongo,
  TimeseriesMongoOptions,
  TimeseriesMongoOptions,
  TimeseriesMongoNative
> {}

/** The options of `createMeasurement`, passed to MongoDB's `timeseries` options. */
export interface MongoMeasurementOptions {
  /** How far apart the points of a series usually are; MongoDB's default when missing. */
  readonly granularity?: 'seconds' | 'minutes' | 'hours';
  /** How long the points stay, in seconds; for ever when missing. */
  readonly expireAfterSeconds?: number;
}

/** The collection of the records (`getRecord`, `setRecordIf`), a plain one beside the series. */
const RECORDS = 'leyyo_timeseries_records';

/** The error code of MongoDB for a key that is taken (a unique index, `_id` included). */
const DUPLICATE_KEY = 11000;

/** A record: its key in `_id`, its value. */
interface StoredRecord {
  readonly _id: string;
  readonly value: string;
}

/** MongoDB's error codes, by class. */
const CODES: Readonly<Record<number, TimeseriesErrorClass>> = {
  2: TimeseriesQueryError, // BadValue
  13: TimeseriesAuthenticationError, // Unauthorized
  14: TimeseriesQueryError, // TypeMismatch
  18: TimeseriesAuthenticationError, // AuthenticationFailed
  26: TimeseriesQueryError, // NamespaceNotFound
  48: TimeseriesQueryError, // NamespaceExists
  50: TimeseriesTimeoutError, // MaxTimeMSExpired
  121: TimeseriesQueryError, // DocumentValidationFailure
  91: TimeseriesUnavailableError, // ShutdownInProgress
  189: TimeseriesUnavailableError, // PrimarySteppedDown
  10107: TimeseriesUnavailableError, // NotWritablePrimary
};

/** Names of the driver's errors for a connection that broke or could not be made. */
const CONNECTION_ERRORS = new Set([
  'MongoNetworkError',
  'MongoServerSelectionError',
  'MongoTopologyClosedError',
  'MongoNotConnectedError',
  'MongoPoolClosedError',
]);

/**
 * Time series in MongoDB's time series collections, over a connection of
 * `@leyyo/document-mongodb`: `TimeseriesMongo.create().configure(TIMESERIES_MONGO_CONFIG).attach()`
 * reads `TIMESERIES_MONGO_*`, `.configure({ url, database })` takes the options. When it opens (on its first call, at bootstrap when eager) it
 * shares an attached `DocumentMongodb` with the same parameters (and no `.native(...)`), or opens
 * one of its own, which it closes with itself. A point is a document of the
 * collection named by its measurement: the time in `time`, the tags in `tags`, every field at the
 * top. A missing collection would be created by MongoDB as a plain one, so the application
 * creates them first, with `createMeasurement('cpu')` or its own command. There are no text
 * queries; reads go through `range` (an aggregation pipeline) or `native` (the `Db`).
 */
export class TimeseriesMongo extends TimeseriesBase<mongodb.Db, TimeseriesMongoOptions> {
  override readonly hasQuery: boolean = false;
  private readonly _library: TimeseriesMongoNative | undefined;
  /**
   * The stores it opened itself, by their database, so one that opens late, after its caller gave
   * up, never takes the place of the live one; a shared store is not here.
   */
  private readonly _owned = new WeakMap<mongodb.Db, DocumentMongodb>();

  /** The setup of a MongoDB time series connection. */
  static create(name?: string): TimeseriesMongoSetup {
    return new TimeseriesMongoSetup(
      name,
      (settings, n, library, hooks) => new TimeseriesMongo(n, settings, library, hooks),
      TimeseriesMongoConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesMongoOptions, TimeseriesMongoOptions>,
    library: TimeseriesMongoNative | undefined,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super('mongo', name, settings, library, hooks);
    this._library = library;
  }

  /**
   * Creates the time series collection of a measurement, with the time and tag fields of this
   * connection; nothing when it exists. A connection left for its first call opens here.
   * @throws {TimeseriesUnavailableError} when the connection cannot open or is closed, and the
   * other error classes, mapped from the driver's error.
   */
  async createMeasurement(measurement: string, options?: MongoMeasurementOptions): Promise<void> {
    await this.openOnFirstUse();
    if (!this.isConnected) {
      throw new TimeseriesUnavailableError({
        connection: this.name,
        driver: this.tech,
        op: 'create',
      });
    }
    const db = this.native;
    // The server stops the commands at the limit of the call too (maxTimeMS), so a call that gave
    // up leaves nothing running.
    const timeoutMs = this.callTimeoutMs;
    const limit = timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {};
    await this.runCall('create', async () => {
      const found = await db
        .listCollections({ name: measurement }, { nameOnly: true, ...limit })
        .toArray();
      if (found.length > 0) {
        return;
      }
      await db.createCollection(measurement, {
        ...limit,
        timeseries: {
          timeField: this._timeField(),
          metaField: this._metaField(),
          ...(options?.granularity === undefined ? {} : { granularity: options.granularity }),
        },
        ...(options?.expireAfterSeconds === undefined
          ? {}
          : { expireAfterSeconds: options.expireAfterSeconds }),
      });
    });
  }

  /**
   * Resolves the store and opens it when it is not.
   * @throws {DeveloperError} `leyyo.document.not-found`,
   * `leyyo.timeseries.mongo.not-a-mongo-store` for a store of another driver.
   */
  protected async open(): Promise<mongodb.Db> {
    const setup = DocumentMongodb.create(this.name).configure(this._serverOf());
    const own = (this._library === undefined ? setup : setup.native(this._library)).$leyyo.build();
    const attached = documents
      .list()
      .filter((d): d is DocumentMongodb => d instanceof DocumentMongodb);
    const shared = this.shareOf(own, attached, 'document');
    const store = shared ?? own;
    try {
      // A shared connection may not be open yet when this host starts first; opening it again is
      // nothing, and its own host closes it.
      await store.connect();
    } catch (e) {
      throw this._fromStore(e);
    }
    const { db } = store.connected;
    if (shared === undefined) {
      this._owned.set(db, store);
    }
    return db;
  }

  protected async shut(native: mongodb.Db): Promise<void> {
    await this._owned.get(native)?.close();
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
        [this._metaField()]: { ...point.tags },
        [this._timeField()]: point.time,
      });
      byMeasurement.set(point.measurement, docs);
    }
    for (const [measurement, docs] of byMeasurement) {
      await native.collection(measurement).insertMany(docs, { ordered: false });
    }
  }

  protected override readonly hasNativeAggregation: boolean = true;

  /** An aggregation pipeline; buckets of epoch milliseconds. */
  protected async fetch(
    native: mongodb.Db,
    range: TimeseriesFieldRange,
  ): Promise<TimeseriesRangeRow[]> {
    const groupBy = range.groupBy ?? [];
    const time = `$${this._timeField()}`;
    const tagOf = (tag: string): string => `$${this._metaField()}.${tag}`;
    const match: mongodb.Document = {
      [this._timeField()]: { $gte: range.from, $lt: range.to },
      [range.field]: { $type: ['number', 'bool'] },
    };
    for (const [k, v] of Object.entries(range.where ?? {})) {
      match[`${this._metaField()}.${k}`] = v;
    }
    const value = { $convert: { input: `$${range.field}`, to: 'double' } };
    const groups = Object.fromEntries(groupBy.map((g, index) => [`g${String(index)}`, tagOf(g)]));
    const aggregate = range.aggregate;
    const pipeline: mongodb.Document[] = [{ $match: match }];
    if (aggregate === undefined) {
      pipeline.push({ $project: { _id: 0, t: time, v: value, ...groups } });
    } else {
      const ms = { $toLong: time };
      const accumulator = aggregate.fn === 'count' ? { $sum: 1 } : { [`$${aggregate.fn}`]: value };
      pipeline.push(
        { $sort: { [this._timeField()]: 1 } },
        {
          $group: {
            _id: { b: { $subtract: [ms, { $mod: [ms, aggregate.everyMs] }] }, ...groups },
            v: accumulator,
          },
        },
        { $project: { _id: 0, t: { $toDate: '$_id.b' }, v: 1, ...this._idGroups(groupBy) } },
      );
    }
    // One more than maxRows is enough to know the result is too large; the cursor is closed there.
    pipeline.push({ $limit: this.maxRows + 1 });
    // The server stops the pipeline at the limit of the call (MaxTimeMSExpired), so a range the
    // call gave up on does not run on.
    const timeoutMs = this.callTimeoutMs;
    const docs = await this.collect(
      'range',
      native
        .collection(range.measurement)
        .aggregate(pipeline, timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {}),
    );
    return docs.map((d) => ({
      time: d['t'] as Date,
      value: Number(d['v']),
      tags: Object.fromEntries(
        groupBy.map((g, index) => [g, timeseriesDriverTool.stringOf(d[`g${String(index)}`])]),
      ),
    }));
  }

  /** The group tags of a bucket's `_id`, projected to the top. */
  private _idGroups(groupBy: readonly string[]): Record<string, string> {
    return Object.fromEntries(
      groupBy.map((_, index) => [`g${String(index)}`, `$_id.g${String(index)}`]),
    );
  }

  protected run<R>(): Promise<TimeseriesResult<R>> {
    // hasQuery is false: the base never calls it.
    return Promise.resolve({ rows: [] });
  }

  /**
   * Reads the record by its `_id` from a plain collection, which MongoDB creates on the first
   * insert; a missing one reads as no record.
   */
  protected override async readRecord(
    native: mongodb.Db,
    key: string,
  ): Promise<string | undefined> {
    const found = await native
      .collection<StoredRecord>(RECORDS)
      .findOne({ _id: key }, this._limit());
    return found?.value;
  }

  /**
   * Writes a record in one operation of a single document, which MongoDB applies atomically:
   * a create is `insertOne`, where the unique `_id` lets only one of the takers in (the others get
   * a duplicate key, `false`); a change or a removal filters on `_id` and the value expected, so
   * it matches only while the document still holds it, and its count says whether it was written.
   */
  protected override async writeRecordIf(
    native: mongodb.Db,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    const target = native.collection<StoredRecord>(RECORDS);
    const limit = this._limit();
    if (expected === undefined) {
      if (next === undefined) {
        return (await target.countDocuments({ _id: key }, { limit: 1, ...limit })) === 0;
      }
      try {
        await target.insertOne({ _id: key, value: next }, limit);
        return true;
      } catch (e) {
        if ((e as { code?: unknown } | undefined)?.code === DUPLICATE_KEY) {
          return false;
        }
        throw e;
      }
    }
    if (next === undefined) {
      const { deletedCount } = await target.deleteOne({ _id: key, value: expected }, limit);
      return deletedCount === 1;
    }
    const { matchedCount } = await target.updateOne(
      { _id: key, value: expected },
      { $set: { value: next } },
      limit,
    );
    return matchedCount === 1;
  }

  /** The limit of a call as MongoDB's `maxTimeMS`, so the server stops a call that gave up. */
  private _limit(): { maxTimeMS?: number } {
    const timeoutMs = this.callTimeoutMs;
    return timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {};
  }

  /**
   * Sets how long the points of a measurement's time series collection stay (`collMod` with
   * `expireAfterSeconds`; `keepMs: 0` turns it off). The collection must exist
   * (`createMeasurement`); a missing one is a `TimeseriesQueryError` (NamespaceNotFound).
   * @throws {DeveloperError} `leyyo.timeseries.retention-scope` without a measurement,
   * `leyyo.timeseries.invalid-policy` for a time that is not whole seconds.
   */
  protected override async applyRetention(
    native: mongodb.Db,
    retention: TimeseriesRetention,
  ): Promise<void> {
    const measurement = retention.measurement;
    if (measurement === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.retention-scope',
        'MongoDB keeps a retention per time series collection: name the measurement',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The points of a measurement are a time series collection; expireAfterSeconds is a setting of each collection, not of the database.',
          fix: "Name the measurement: timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs }), one step per collection.",
        },
      );
    }
    if (retention.keepMs % 1000 !== 0) {
      throw new DeveloperError(
        'leyyo.timeseries.invalid-policy',
        'MongoDB keeps a retention in whole seconds',
        {
          connection: this.name,
          driver: this.tech,
          option: 'keepMs',
          measurement,
          hint: 'expireAfterSeconds of a time series collection is a whole number of seconds.',
          fix: 'Give keepMs as a multiple of 1000, e.g. 30 * 86_400_000 for 30 days.',
        },
      );
    }
    const timeoutMs = this.callTimeoutMs;
    await native.command({
      collMod: measurement,
      expireAfterSeconds: retention.keepMs === 0 ? 'off' : retention.keepMs / 1000,
      ...(timeoutMs > 0 ? { maxTimeMS: timeoutMs } : {}),
    });
  }

  /** MongoDB has no rule that aggregates points as they come. */
  protected override policyRefusal(kind: 'retention' | 'downsampling'): {
    readonly hint: string;
    readonly fix: string;
  } {
    return kind === 'downsampling'
      ? {
          hint: 'MongoDB has no continuous aggregation: a time series collection keeps the points as they are written, and nothing aggregates them into another collection on its own.',
          fix: 'Run an aggregation with $merge into the coarser collection from a scheduled job (@leyyo/scheduler), or aggregate when reading (range with aggregate).',
        }
      : super.policyRefusal(kind);
  }

  protected errorClassOf(e: unknown): TimeseriesErrorClass | undefined {
    if (!(e instanceof Error)) {
      return undefined;
    }
    if (e.name === 'MongoNetworkTimeoutError' || e.name === 'MongoOperationTimeoutError') {
      return TimeseriesTimeoutError;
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
    return (cls ?? TimeseriesDatabaseError).from(e, {
      connection: this.name,
      driver: this.tech,
      op: 'connect',
    });
  }

  /** The field of the time in every document. */
  private _timeField(): string {
    return this.resolved().timeField ?? 'time';
  }

  /** The field of the tags in every document. */
  private _metaField(): string {
    return this.resolved().metaField ?? 'tags';
  }

  /** The connection parameters of the options: those of `@leyyo/document-mongodb` (`dsr.5.5`). */
  private _serverOf(): DocumentMongodbOptions {
    const o = this.resolved();
    return {
      url: o.url,
      database: o.database,
      username: o.username,
      password: o.password,
      scanLimit: o.scanLimit,
    };
  }
}
