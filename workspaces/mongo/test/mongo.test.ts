import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { documents } from '@leyyo/document';
import { MongoStore } from '@leyyo/document-mongodb';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import { MongoTimeseries } from '@leyyo/timeseries-mongo';

// Runs against a real server when MONGO_URL is set (mongodb://host:27017/database); skipped
// otherwise.
const url = process.env['MONGO_URL'];

/** The store's options from a connection URL. */
function storeOf(value: string): { url: string; database: string } {
  const parsed = new URL(value);
  return { url: `${parsed.protocol}//${parsed.host}`, database: parsed.pathname.slice(1) };
}

describe.skipIf(url === undefined)('[2] MongoDB server', () => {
  const store = MongoStore.create('timeseries-suite')
    .mongo(storeOf(url ?? 'mongodb://127.0.0.1:1/x'))
    .attach();

  // Registered before the suite's own afterAll, so it runs after it (after hooks run in reverse
  // order): the suite drops its collections first.
  afterAll(async () => {
    await store.close();
  });

  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      const setup = MongoTimeseries.create(name).store(store);
      return (maxBatchPoints === undefined ? setup : setup.timeseries({ maxBatchPoints })).attach();
    },
    prepare: (db, m) => (db as MongoTimeseries).createMeasurement(m),
    drop: async (db, m) => {
      await (db as MongoTimeseries).native.collection(m).drop();
    },
    read: async (db, m) => {
      const docs = await (db as MongoTimeseries).native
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
  });

  it('[3.1.1] a missing store or a store of another kind stops connect', async () => {
    const missing = MongoTimeseries.create('a').store('nope').attach();
    await expect(missing.connect()).rejects.toMatchObject({ code: 'leyyo.document.not-found' });
    const wrong = MongoTimeseries.create('b')
      .store({} as MongoStore)
      .attach();
    await expect(wrong.connect()).rejects.toMatchObject({
      code: 'leyyo.timeseries.mongo.not-a-mongo-store',
    });
  });

  it('[3.1.2] a server that cannot be reached stops connect', async () => {
    const store = MongoStore.create()
      .mongo({ url: 'mongodb://127.0.0.1:1', database: 'x', serverSelectionTimeoutMS: 500 })
      .attach();
    const db = MongoTimeseries.create().store(store).attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.3] maps the codes and errors of the driver', () => {
    const db = MongoTimeseries.create().attach();
    const coded = (code: number): Error => Object.assign(new Error('mongo'), { code });
    expect(db.mapError(coded(18))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(coded(2))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(coded(1))).toBeInstanceOf(TimeseriesDatabaseError);
    const network = new Error('down');
    network.name = 'MongoServerSelectionError';
    expect(db.mapError(network)).toBeInstanceOf(TimeseriesUnavailableError);
  });

  it('[3.1.4] has no text queries; createMeasurement needs an open connection', async () => {
    const db = MongoTimeseries.create().attach();
    expect(db.hasQuery).toBe(false);
    await expect(db.createMeasurement('cpu')).rejects.toThrow(TimeseriesUnavailableError);
  });
});
