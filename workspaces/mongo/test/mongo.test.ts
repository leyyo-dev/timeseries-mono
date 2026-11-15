import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import {
  TIMESERIES_MONGO_CONFIG,
  TimeseriesMongo,
  TimeseriesMongoConfig,
} from '@leyyo/timeseries-mongo';

// Runs against a real server when TIMESERIES_MONGO_URL is set (mongodb://host:27017, with
// TIMESERIES_MONGO_DATABASE or DOCUMENT_MONGODB_DATABASE); skipped otherwise.
const env = testTool.envOf('TIMESERIES_MONGO');
const url = env['url'];
const server = {
  url: url ?? 'mongodb://127.0.0.1:1',
  database: env['database'] ?? testTool.envOf('DOCUMENT_MONGODB')['database'] ?? 'leyyo_test',
};

// Nothing listens here, so a connection opened to it fails.
const NOWHERE = { url: 'mongodb://127.0.0.1:1', database: 'x' };

describe.skipIf(url === undefined)('[2] MongoDB server', () => {
  // The time series connections share this attached connection (dsr.5.5); attached when the suite
  // runs, so a skipped suite leaves the pool empty.
  let store: DocumentMongodb | undefined;
  beforeAll(() => {
    store = DocumentMongodb.create('timeseries-suite').configure(server).attach();
  });

  // Registered before the suite's own afterAll, so it runs after it (after hooks run in reverse
  // order): the suite drops its collections first.
  afterAll(async () => {
    await store?.close();
  });

  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) =>
      TimeseriesMongo.create(name)
        .configure({ ...server, ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach(),
    prepare: (db, m) => (db as TimeseriesMongo).createMeasurement(m),
    drop: async (db, m) => {
      await (db as TimeseriesMongo).native.collection(m).drop();
    },
    read: async (db, m) => {
      const docs = await (db as TimeseriesMongo).native
        .collection(m)
        .find({}, { sort: { time: 1 } })
        .toArray();
      return docs.map((d) => ({
        time: (d['time'] as Date).getTime(),
        host: String((d['tags'] as Record<string, string>)['host']),
        value: d['value'] as number,
      }));
    },
  });
});

describe('[3.1] setup and error mapping', () => {
  afterEach(() => {
    documents.$testReset();
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  it('[3.1.1] several matching document connections stop connect', async () => {
    DocumentMongodb.create('one').configure(NOWHERE).attach();
    DocumentMongodb.create('two').configure(NOWHERE).attach();
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    await expect(db.connect()).rejects.toMatchObject({ code: 'leyyo.timeseries.ambiguous-share' });
  });

  it('[3.1.2] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesMongo.create()
      .configure(NOWHERE)
      .native({ serverSelectionTimeoutMS: 500 })
      .attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.3] maps the codes and errors of the driver', () => {
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    const coded = (code: number): Error => Object.assign(new Error('mongo'), { code });
    expect(db.mapError(coded(18))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(coded(2))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(coded(50))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(coded(1))).toBeInstanceOf(TimeseriesDatabaseError);
    const network = new Error('down');
    network.name = 'MongoServerSelectionError';
    expect(db.mapError(network)).toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[3.1.4] has no text queries; createMeasurement needs an open connection', async () => {
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    expect(db.hasQuery).toBe(false);
    await expect(db.createMeasurement('cpu')).rejects.toThrow(TimeseriesUnavailableError);
  });

  it('[3.1.5] the config falls back to DOCUMENT_MONGODB_*, except the secret URL', () => {
    vi.stubEnv('DOCUMENT_MONGODB_URL', 'mongodb://not-read');
    vi.stubEnv('DOCUMENT_MONGODB_DATABASE', 'app');
    vi.stubEnv('TIMESERIES_MONGO_URL', 'mongodb://metrics:27017');
    vi.stubEnv('TIMESERIES_MONGO_DATABASE', undefined);
    vi.stubEnv('TIMESERIES_MONGO_TIME_FIELD', 'at');
    const db = TimeseriesMongo.create().configure(TIMESERIES_MONGO_CONFIG).attach();
    config.load({ sources: [envSource()] });
    expect(db.$leyyo.options()).toMatchObject({
      url: 'mongodb://metrics:27017',
      database: 'app',
      timeField: 'at',
    });
  });
});

describe('[3.2] sealed fields', () => {
  it('[3.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesMongoConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(expect.arrayContaining(['metaField', 'timeField']));
    expect(sealed.filter((f) => ['maxBatchPoints'].includes(f ?? ''))).toEqual([]);
  });
});

/** Five points of a measurement, a second apart. */
const fivePoints = (m: string) =>
  Array.from({ length: 5 }, (_, index) => ({
    measurement: m,
    tags: { host: 'a' },
    fields: { value: index },
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
  }));

describe.skipIf(url === undefined)('[3.3] row limit', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.3.1] a range of more rows than maxRows stops the cursor with TimeseriesTooManyRowsError', async () => {
    const db = TimeseriesMongo.create('rows')
      .configure({ ...server, maxRows: 3 })
      .attach();
    await db.connect();
    const m = `rows_${String(Date.now())}`;
    try {
      await db.createMeasurement(m);
      await db.write(fivePoints(m));
      const error = await testTool.rejectionOf(
        db.range({
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        }),
      );
      expect(error).toBeInstanceOf(TimeseriesTooManyRowsError);
      expect((error as TimeseriesTooManyRowsError).params).toMatchObject({
        op: 'range',
        maxRows: 3,
      });
      const one = await db.range({
        ...{
          measurement: m,
          field: 'value',
          from: new Date(Date.UTC(2026, 0, 1)),
          to: new Date(Date.UTC(2026, 0, 2)),
        },
        aggregate: { fn: 'avg', everyMs: 60_000 },
      });
      expect(one[0]?.points).toHaveLength(1);
    } finally {
      await db.native
        .collection(m)
        .drop()
        .catch(() => undefined);
      await db.close();
    }
  });
});
