import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries-testing';
import {
  TIMESERIES_MONGO_CONFIG,
  TimeseriesMongo,
  TimeseriesMongoConfig,
} from '@leyyo/timeseries-mongo';
import { vitestKit } from '@leyyo/test/vitest';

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

describe.skipIf(url === undefined)('MongoDB server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-mongo',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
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

describe('setup and error mapping', () => {
  afterEach(() => {
    documents.$testReset();
    timeseries.$testReset();
    config.$testReset();
    vi.unstubAllEnvs();
  });

  test('[timeseries-t96] several matching document connections stop connect', async () => {
    DocumentMongodb.create('one').configure(NOWHERE).attach();
    DocumentMongodb.create('two').configure(NOWHERE).attach();
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    await assert.rejects(
      db.connect(),
      testMatch.error({ code: 'leyyo.timeseries.ambiguous-share' }),
    );
  });

  test('[timeseries-t97] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesMongo.create()
      .configure(NOWHERE)
      .native({ serverSelectionTimeoutMS: 500 })
      .attach();
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[timeseries-t98] maps the codes and errors of the driver', () => {
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    const coded = (code: number): Error => Object.assign(new Error('mongo'), { code });
    assert.ok(db.mapError(coded(18)) instanceof TimeseriesAuthenticationError);
    assert.ok(db.mapError(coded(2)) instanceof TimeseriesQueryError);
    assert.ok(db.mapError(coded(50)) instanceof TimeseriesTimeoutError);
    assert.ok(db.mapError(coded(1)) instanceof TimeseriesDatabaseError);
    const network = new Error('down');
    network.name = 'MongoServerSelectionError';
    assert.ok(db.mapError(network) instanceof TimeseriesUnavailableError);
  });

  test('[timeseries-t99] has no text queries; createMeasurement needs an open connection', async () => {
    const db = TimeseriesMongo.create().configure(NOWHERE).attach();
    assert.equal(db.hasQuery, false);
    await assert.rejects(db.createMeasurement('cpu'), TimeseriesUnavailableError);
  });

  test('[timeseries-t100] the config falls back to DOCUMENT_MONGODB_*, except the secret URL', () => {
    vi.stubEnv('DOCUMENT_MONGODB_URL', 'mongodb://not-read');
    vi.stubEnv('DOCUMENT_MONGODB_DATABASE', 'app');
    vi.stubEnv('TIMESERIES_MONGO_URL', 'mongodb://metrics:27017');
    vi.stubEnv('TIMESERIES_MONGO_DATABASE', undefined);
    vi.stubEnv('TIMESERIES_MONGO_TIME_FIELD', 'at');
    const db = TimeseriesMongo.create().configure(TIMESERIES_MONGO_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(db.$leyyo.options(), {
      url: 'mongodb://metrics:27017',
      database: 'app',
      timeField: 'at',
    });
  });
});

describe('sealed fields', () => {
  test('[timeseries-t101] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesMongoConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    testMatch.same(sealed, testMatch.someOf(['metaField', 'timeField']));
    testMatch.same(
      sealed.filter((f) => ['maxBatchPoints'].includes(f ?? '')),
      [],
    );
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

describe.skipIf(url === undefined)('row limit', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-mongo',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t102] a range of more rows than maxRows stops the cursor with TimeseriesTooManyRowsError', async () => {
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
      assert.ok(error instanceof TimeseriesTooManyRowsError);
      testMatch.like(error.params, {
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
      assert.equal(one[0]?.points.length, 1);
    } finally {
      await db.native
        .collection(m)
        .drop()
        .catch(() => undefined);
      await db.close();
    }
  });
  test('[timeseries-t103] a range runs on the server at most timeoutMs (maxTimeMS); 0 sets no limit', async () => {
    const aggregate = vi.spyOn(mongodb.Collection.prototype, 'aggregate');
    const m = `limit_${String(Date.now())}`;
    try {
      for (const [name, timeoutMs] of [
        ['limited', 5_000],
        ['unlimited', 0],
      ] as const) {
        const db = TimeseriesMongo.create(name)
          .configure({ ...server, timeoutMs })
          .attach();
        await db.connect();
        try {
          await db.range({
            measurement: m,
            field: 'value',
            from: new Date(Date.UTC(2026, 0, 1)),
            to: new Date(Date.UTC(2026, 0, 2)),
          });
        } finally {
          await db.close();
        }
      }
      testMatch.same(
        aggregate.mock.calls.map((c) => (c[1] as { maxTimeMS?: number } | undefined)?.maxTimeMS),
        [5_000, undefined],
      );
    } finally {
      aggregate.mockRestore();
    }
  });
  test('[timeseries-t104] createMeasurement runs under the call limit: a server that never answers fails with TimeseriesTimeoutError', async () => {
    const db = TimeseriesMongo.create('create-limit')
      .configure({ ...server, timeoutMs: 200 })
      .attach();
    await db.connect();
    const list = vi
      .spyOn(mongodb.Db.prototype, 'listCollections')
      .mockReturnValue({ toArray: () => new Promise<never>(() => undefined) } as never);
    try {
      const startedAt = Date.now();
      const error = await testTool.rejectionOf(db.createMeasurement('never'));
      assert.ok(error instanceof TimeseriesTimeoutError);
      testMatch.like(error.params, { connection: 'create-limit', op: 'create', timeoutMs: 200 });
      assert.ok(Date.now() - startedAt < 2_000);
      testMatch.like(list.mock.calls[0]?.[1], { nameOnly: true, maxTimeMS: 200 });
    } finally {
      list.mockRestore();
      await db.close();
    }
  });
});

describe.skipIf(url === undefined)('retention and downsampling', () => {
  vitestKit.useRealRun({
    package: '@leyyo/timeseries-mongo',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  afterEach(() => {
    timeseries.$testReset();
  });

  test('[timeseries-t196] sets expireAfterSeconds of a measurement and turns it off with 0; a step on a missing collection fails with TimeseriesQueryError', async () => {
    const db = TimeseriesMongo.create().configure(server).attach();
    await db.connect();
    const m = `policy_${String(Date.now())}`;
    const expiryOf = async (): Promise<unknown> => {
      const [info] = await db.native.listCollections({ name: m }).toArray();
      const options = info !== undefined && 'options' in info ? info.options : undefined;
      return (options as { expireAfterSeconds?: unknown } | undefined)?.expireAfterSeconds;
    };
    try {
      await db.createMeasurement(m);
      await db.$leyyo.retain({ measurement: m, keepMs: 30 * 86_400_000 });
      assert.equal(await expiryOf(), 30 * 86_400);
      await db.$leyyo.retain({ measurement: m, keepMs: 0 });
      assert.equal(await expiryOf(), undefined);
      await assert.rejects(
        db.$leyyo.retain({ measurement: `${m}_missing`, keepMs: 86_400_000 }),
        TimeseriesQueryError,
      );
    } finally {
      await db.native
        .collection(m)
        .drop()
        .catch(() => undefined);
      await db.close();
    }
  });

  test('[timeseries-t197] no measurement, milliseconds and downsampling are refused with a developer error', async () => {
    const db = TimeseriesMongo.create().configure(server).attach();
    await db.connect();
    const codes: string[] = [];
    for (const call of [
      () => db.$leyyo.retain({ keepMs: 86_400_000 }),
      () => db.$leyyo.retain({ measurement: 'cpu', keepMs: 1500 }),
      () =>
        db.$leyyo.downsample({
          measurement: 'cpu',
          into: 'cpu_1h',
          fields: ['usage'],
          fn: 'avg',
          everyMs: 3_600_000,
          tags: 'all',
        }),
    ]) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof DeveloperError);
      codes.push(e.code);
    }
    testMatch.same(codes, [
      'leyyo.timeseries.retention-scope',
      'leyyo.timeseries.invalid-policy',
      'leyyo.timeseries.no-downsampling',
    ]);
    await db.close();
  });
});

describe('an open its caller gave up', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    timeseries.$testReset();
  });

  test('[timeseries-t249] a client that opens late is closed itself and leaves the live one alone', async () => {
    const gate = Promise.withResolvers<undefined>();
    const opened: DocumentMongodb[] = [];
    const closed: number[] = [];
    vi.spyOn(DocumentMongodb.prototype, 'connect').mockImplementation(async function (
      this: DocumentMongodb,
    ) {
      opened.push(this);
      if (opened.length === 1) {
        await gate.promise;
      }
    });
    vi.spyOn(DocumentMongodb.prototype, 'close').mockImplementation(function (
      this: DocumentMongodb,
    ) {
      closed.push(opened.indexOf(this));
      return Promise.resolve();
    });
    const dbs = new Map<unknown, object>();
    vi.spyOn(DocumentMongodb.prototype, 'connected', 'get').mockImplementation(function (
      this: DocumentMongodb,
    ) {
      const db = dbs.get(this) ?? {};
      dbs.set(this, db);
      return { db } as unknown as DocumentMongodb['connected'];
    });
    const db = TimeseriesMongo.create('late').configure(NOWHERE).attach();
    const controller = new AbortController();
    const first = db.connect(controller.signal);
    await testTool.settle(5);
    controller.abort();
    await assert.rejects(first, TimeseriesUnavailableError);
    await db.connect();
    gate.resolve(undefined);
    await testTool.settle(5);
    assert.deepEqual(closed, [0]);
    await db.close();
    assert.deepEqual(closed, [0, 1]);
  });
});
