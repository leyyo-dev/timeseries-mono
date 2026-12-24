import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import type { DeveloperError } from '@leyyo/core';
import { BaseError, errorTexts, Injectable, logger, stereotypes } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  InjectTimeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesHost,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
  timeseries,
  type TimeseriesBase,
  type TimeseriesPoint,
  type TimeseriesRangeRow,
  type TimeseriesResult,
} from '@leyyo/timeseries';
import {
  type FakeClient,
  fakeLibraryError,
  FakeSetup,
  FakeTimeseries,
  OtherTimeseries,
} from './fake.ts';

/** A fake driver whose range reads rows one by one from an endless source, as a stream does. */
class StreamingTimeseries extends FakeTimeseries {
  /** How many rows the source gave. */
  read = 0;
  /** Whether the source was closed. */
  isSourceClosed = false;

  static override create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new StreamingTimeseries(n, settings, hooks),
      undefined,
    );
  }

  protected override fetch(): Promise<TimeseriesRangeRow[]> {
    return this.collect('range', this._source());
  }

  /** An endless source of rows that counts what it gave and notes when it is closed. */
  private *_source(): Generator<TimeseriesRangeRow> {
    try {
      for (let index = 0; ; index++) {
        this.read++;
        yield { time: new Date(index * 1000), tags: {}, value: index };
      }
    } finally {
      this.isSourceClosed = true;
    }
  }
}

/** A point of `cpu` at the given second of 2026. */
function cpu(second: number): TimeseriesPoint {
  return {
    measurement: 'cpu',
    tags: { host: 'a' },
    fields: { value: second },
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  };
}

afterEach(() => {
  timeseries.$testReset();
});

describe('pool', () => {
  test('[timeseries-t38] gets a connection typed by its class, and checks the class', () => {
    const main = FakeTimeseries.create('main').configure({}).attach();
    assert.equal(timeseries.get(FakeTimeseries, 'main'), main);
    assert.equal(
      testTool.codeOf(() => timeseries.get(OtherTimeseries, 'main')),
      'leyyo.timeseries.wrong-class',
    );
  });

  test('[timeseries-t39] an attached connection has the stereotype `timeseries`, its driver the sub-kind', () => {
    const main = FakeTimeseries.create('main').configure({}).attach();
    assert.equal(stereotypes.of(main)?.kind, 'timeseries');
    assert.equal(stereotypes.of(main)?.sub, 'fake');
  });
});

describe('setup', () => {
  test('[timeseries-t40] each method is called once', () => {
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('a').configure({}).configure({})),
      'leyyo.core.setup.repeated-option',
    );
  });

  test('[timeseries-t41] .configure(...) is required; the memory database reads no config', () => {
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('a').attach()),
      'leyyo.timeseries.missing-options',
    );
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('b').configure('leyyo.x.Config').attach()),
      'leyyo.core.config.no-config',
    );
    const db = FakeTimeseries.create('c').configure({ maxBatchPoints: 5 }).attach();
    testMatch.same(db.options, { maxBatchPoints: 5 });
    const owned = FakeTimeseries.create('d').configure({}).$leyyo.build();
    // Setups a and b failed to attach and are still left over, so a read would throw their error.
    assert.equal(
      timeseries.$leyyo.attached().some((d) => d.name === 'd'),
      false,
    );
    testMatch.same(owned.$leyyo.options(), {});
  });

  test('[timeseries-t42] a name is kebab-case; maxBatchPoints is a positive integer', () => {
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('Main').configure({}).attach()),
      'leyyo.timeseries.invalid-name',
    );
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('a').configure({ maxBatchPoints: 0 }).attach()),
      'leyyo.timeseries.invalid-option',
    );
  });
});

describe('host', () => {
  test('[timeseries-t43] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeTimeseries.create('broken').configure({ eager: true }).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new TimeseriesHost().connect());
    assert.ok(error instanceof TimeseriesDatabaseError);
    testMatch.like(error.params, {
      connection: 'broken',
      op: 'connect',
    });
  });

  test('[timeseries-t44] a connection that fails to close is logged with its name; the others still close', async () => {
    const broken = FakeTimeseries.create('broken').configure({}).attach();
    const other = FakeTimeseries.create('other').configure({}).attach();
    await broken.connect();
    await other.connect();
    const client = other.native;
    broken.failClose = fakeLibraryError('other', 'disk full');
    const lines = logger.$testCapture();
    try {
      await new TimeseriesHost().close();
    } finally {
      logger.$testReset();
    }
    assert.equal(client.isClosed, true);
    const failed = lines.filter((l) => l.level === 'warn');
    assert.equal(failed.length, 1);
    testMatch.like(failed[0], {
      message: 'a time series database failed to close',
      fields: { database: 'broken' },
    });
    assert.notEqual(failed[0]?.error, undefined);
  });

  test('[timeseries-t184] a connection that does not close in time is named in a warning; the others still close', async () => {
    const hung = FakeTimeseries.create('hung').configure({}).attach();
    const other = FakeTimeseries.create('other').configure({}).attach();
    await hung.connect();
    await other.connect();
    vi.spyOn(hung, 'close').mockReturnValue(new Promise<void>(() => undefined));
    const lines = logger.$testCapture();
    try {
      const signal = new AbortController().signal;
      await new TimeseriesHost().close({ stage: 'shutdown', signal, timeoutMs: 20 });
    } finally {
      logger.$testReset();
      vi.restoreAllMocks();
    }
    assert.equal(other.isConnected, false);
    const late = lines.filter((l) => l.level === 'warn');
    assert.equal(late.length, 1);
    testMatch.like(late[0], {
      message: 'a time series database did not close in time',
      fields: { area: 'timeseries', connection: 'hung', timeoutMs: 10 },
    });
  });
});

describe('write', () => {
  test('[timeseries-t45] passes the points to the driver, a missing time set to now', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const before = Date.now();
    await db.write([cpu(1), { measurement: 'cpu', fields: { value: 2 } }]);
    const [batch] = db.native.batches;
    testMatch.same(batch?.[0], cpu(1));
    assert.ok((batch?.[1]?.time.getTime() ?? NaN) >= before);
  });

  test('[timeseries-t46] splits the points into batches of maxBatchPoints', async () => {
    const db = FakeTimeseries.create().configure({ maxBatchPoints: 2 }).attach();
    await db.connect();
    await db.write([cpu(1), cpu(2), cpu(3), cpu(4), cpu(5)]);
    testMatch.same(
      db.native.batches.map((b) => b.length),
      [2, 2, 1],
    );
  });

  test('[timeseries-t47] does nothing for no points; writes nothing before connect', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await assert.rejects(db.write([cpu(1)]), TimeseriesUnavailableError);
    assert.equal(
      testTool.codeOf(() => db.native),
      'leyyo.timeseries.not-open',
    );
    await db.connect();
    await db.write([]);
    testMatch.same(db.native.batches, []);
  });

  test('[timeseries-t48] refuses a point without a measurement or fields', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const empty = await testTool.rejectionOf(
      db.write([cpu(1), { measurement: 'cpu', fields: {} }]),
    );
    assert.equal((empty as DeveloperError).code, 'leyyo.timeseries.invalid-point');
    const unnamed = await testTool.rejectionOf(
      db.write([{ measurement: '', fields: { value: 1 } }]),
    );
    assert.equal((unnamed as DeveloperError).code, 'leyyo.timeseries.invalid-point');
    testMatch.same(db.native.batches, []);
  });

  test('[timeseries-t49] maps the errors of the library with the operation `write`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const original = fakeLibraryError('quota', 'too many points');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.write([cpu(1)]));
    assert.ok(error instanceof TimeseriesQuotaError);
    testMatch.like(error.params, {
      connection: 'main',
      op: 'write',
    });
    assert.ok(error.$causes.includes(original));
  });
});

describe('query and errors', () => {
  test('[timeseries-t50] passes the query and its parameters to the driver', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.next = { rows: [{ value: 1 }] };
    const result = await db.query('SELECT value FROM cpu WHERE host = $host', { host: 'a' });
    testMatch.same(result, { rows: [{ value: 1 }] });
    testMatch.same(db.native.calls, [
      { text: 'SELECT value FROM cpu WHERE host = $host', params: { host: 'a' } },
    ]);
  });

  test('[timeseries-t51] runs nothing before connect; a database without queries refuses them', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await assert.rejects(db.query('SELECT 1'), TimeseriesUnavailableError);
    const none = FakeTimeseries.create('none').configure({ hasQuery: false }).attach();
    await none.connect();
    const error = await testTool.rejectionOf(none.query('SELECT 1'));
    assert.equal((error as DeveloperError).code, 'leyyo.timeseries.no-query');
  });

  test('[timeseries-t52] maps the errors of the library with the operation `query`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('query', 'syntax');
    const error = await testTool.rejectionOf(db.query('SELEC 1'));
    assert.ok(error instanceof TimeseriesQueryError);
    testMatch.like(error.params, { op: 'query' });
  });

  test('[timeseries-t53] an unknown error is TimeseriesDatabaseError; an error of the platform stays', () => {
    const db = FakeTimeseries.create().configure({}).attach();
    assert.ok(db.mapError(fakeLibraryError('other')) instanceof TimeseriesDatabaseError);
    const own = new TimeseriesUnavailableError({ connection: 'x', op: 'y' });
    assert.equal(db.mapError(own), own);
  });
});

describe('injection', () => {
  test('[timeseries-t54] injects a connection by its name and by its class', () => {
    @Injectable()
    class MetricService {
      @InjectTimeseries()
      accessor main!: TimeseriesBase;
      @InjectTimeseries('metrics')
      accessor metrics!: TimeseriesBase;
      @InjectTimeseries(FakeTimeseries, 'metrics')
      accessor typed!: FakeTimeseries;
      @InjectTimeseries(OtherTimeseries, 'metrics')
      accessor wrong!: OtherTimeseries;
    }
    const service = new MetricService();
    const main = FakeTimeseries.create().configure({}).attach();
    const metrics = FakeTimeseries.create('metrics').configure({}).attach();
    assert.equal(service.main, main);
    assert.equal(service.metrics, metrics);
    assert.equal(service.typed, metrics);
    assert.equal(
      testTool.codeOf(() => service.wrong),
      'leyyo.timeseries.wrong-class',
    );
  });
});

describe('range', () => {
  /** A raw row at the given second of 2026. */
  const row = (second: number, host: string, value: number) => ({
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
    tags: { host },
    value,
  });
  const from = new Date(Date.UTC(2026, 0, 1));
  const to = new Date(Date.UTC(2026, 0, 2));

  test('[timeseries-t55] refuses a wrong range before it reaches the driver', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const wrong = [
      { measurement: '', field: 'v', from, to },
      { measurement: 'm', field: 'v', from: to, to: from },
      { measurement: 'm', field: 'v', from, to, groupBy: [''] },
      { measurement: 'm', field: 'v', from, to, aggregate: { fn: 'avg' as const, everyMs: 1.5 } },
      {
        measurement: 'm',
        field: 'v',
        from,
        to,
        aggregate: { fn: 'median' as unknown as 'avg', everyMs: 1000 },
      },
    ];
    for (const range of wrong) {
      const error = await testTool.rejectionOf(db.range(range));
      assert.equal((error as DeveloperError).code, 'leyyo.timeseries.invalid-range');
    }
    testMatch.same(db.native.ranges, []);
  });

  test('[timeseries-t56] aggregates raw rows of the driver into epoch buckets, per groupBy series', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.rows = [row(9, 'b', 5), row(1, 'a', 1), row(4, 'a', 3), row(6, 'a', 10)];
    const series = await db.range({
      measurement: 'm',
      field: 'v',
      from,
      to,
      groupBy: ['host'],
      aggregate: { fn: 'last', everyMs: 5000 },
    });
    testMatch.same(
      series.map((s) => [s.tags, s.points.map((p) => [p.time.getUTCSeconds(), p.value])]),
      [
        [
          { host: 'a' },
          [
            [0, 3],
            [5, 10],
          ],
        ],
        [{ host: 'b' }, [[5, 5]]],
      ],
    );
  });

  test('[timeseries-t57] maps the errors of the driver with the operation `range`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await assert.rejects(
      db.range({ measurement: 'm', field: 'v', from, to }),
      TimeseriesUnavailableError,
    );
    await db.connect();
    db.native.next = fakeLibraryError('query', 'no such table');
    const error = await testTool.rejectionOf(db.range({ measurement: 'm', field: 'v', from, to }));
    assert.ok(error instanceof TimeseriesQueryError);
    testMatch.like(error.params, { op: 'range' });
  });

  test('[timeseries-t58] refuses where and groupBy names that are not label names, and empty where values', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const wrong = [
      { where: { 'tenant!': 'a' } },
      { where: { 'tenant=a,b': 'a' } },
      { where: { '': 'a' } },
      { where: { tenant: '' } },
      { groupBy: ['host name'] },
      { groupBy: ['1host'] },
    ];
    for (const extra of wrong) {
      const error = await testTool.rejectionOf(
        db.range({ measurement: 'm', field: 'v', from, to, ...extra }),
      );
      assert.equal((error as DeveloperError).code, 'leyyo.timeseries.invalid-range');
    }
    testMatch.same(db.native.ranges, []);
    await db.range({
      measurement: 'm',
      field: 'v',
      from,
      to,
      where: { _tenant_1: 'a,b' },
      groupBy: ['Host_2'],
    });
    assert.equal(db.native.ranges.length, 1);
  });
});

describe('row limit', () => {
  const from = new Date(Date.UTC(2026, 0, 1));
  const to = new Date(Date.UTC(2026, 0, 2));
  const rows = (count: number): TimeseriesRangeRow[] =>
    Array.from({ length: count }, (_, index) => ({
      time: new Date(from.getTime() + index * 1000),
      tags: {},
      value: index,
    }));

  test('[timeseries-t59] a range of more rows than maxRows is TimeseriesTooManyRowsError with the limit; maxRows rows pass', async () => {
    const db = FakeTimeseries.create().configure({ maxRows: 3 }).attach();
    await db.connect();
    db.native.rows = rows(3);
    const series = await db.range({ measurement: 'cpu', field: 'value', from, to });
    assert.equal(series[0]?.points.length, 3);
    db.native.rows = rows(4);
    const error = await testTool.rejectionOf(
      db.range({ measurement: 'cpu', field: 'value', from, to }),
    );
    assert.ok(error instanceof TimeseriesTooManyRowsError);
    assert.ok(error instanceof TimeseriesQueryError);
    testMatch.like(error.params, {
      connection: 'main',
      op: 'range',
      maxRows: 3,
    });
  });

  test('[timeseries-t60] a query of more rows than maxRows is TimeseriesTooManyRowsError', async () => {
    const db = FakeTimeseries.create().configure({ maxRows: 2 }).attach();
    await db.connect();
    db.native.next = { rows: [{ a: 1 }, { a: 2 }, { a: 3 }] };
    const error = await testTool.rejectionOf(db.query('SELECT a FROM t'));
    assert.ok(error instanceof TimeseriesTooManyRowsError);
    testMatch.like(error.params, { op: 'query', maxRows: 2 });
  });

  test('[timeseries-t232] too many rows answer a caller with the limit but no connection or driver, while the service reads them all', async () => {
    const db = FakeTimeseries.create().configure({ maxRows: 2 }).attach();
    await db.connect();
    db.native.next = { rows: [{ a: 1 }, { a: 2 }, { a: 3 }] };
    const error = await testTool.rejectionOf(db.query('SELECT a FROM t'));
    assert.ok(error instanceof TimeseriesTooManyRowsError);
    testMatch.like(error.params, { connection: 'main', driver: 'fake', op: 'query', maxRows: 2 });
    assert.ok(error.message.includes('main'));
    const json = error.toPublicJSON();
    assert.deepEqual(json.params, { op: 'query', maxRows: 2 });
    assert.equal(json.message, 'Time series database gave more than 2 rows (query)');
    assert.equal(errorTexts.localize(error), json.message);
  });

  test('[timeseries-t233] every error class of the package keeps the same params out of an answer', () => {
    const params = {
      connection: 'main',
      driver: 'fake',
      measurement: 'cpu',
      bucket: 'metrics',
      op: 'range',
      maxRows: 3,
    };
    for (const cls of [
      TimeseriesAuthenticationError,
      TimeseriesDatabaseError,
      TimeseriesQueryError,
      TimeseriesQuotaError,
      TimeseriesTimeoutError,
      TimeseriesTooManyRowsError,
      TimeseriesUnavailableError,
    ]) {
      const error = new cls(params);
      assert.deepEqual(error.toPublicJSON().params, { op: 'range', maxRows: 3 }, cls.name);
      assert.equal(error.params['measurement'], 'cpu', cls.name);
    }
  });

  test('[timeseries-t61] collect stops reading at maxRows + 1 and closes the source', async () => {
    const db = StreamingTimeseries.create()
      .configure({ maxRows: 5 })
      .attach() as StreamingTimeseries;
    await db.connect();
    const error = await testTool.rejectionOf(
      db.range({ measurement: 'cpu', field: 'value', from, to }),
    );
    assert.ok(error instanceof TimeseriesTooManyRowsError);
    assert.equal(db.read, 6);
    assert.equal(db.isSourceClosed, true);
  });

  test('[timeseries-t62] maxRows is a positive integer, 100000 by default', async () => {
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('a').configure({ maxRows: 0 }).attach()),
      'leyyo.timeseries.invalid-option',
    );
    assert.equal(
      testTool.codeOf(() => FakeTimeseries.create('b').configure({ maxRows: 1.5 }).attach()),
      'leyyo.timeseries.invalid-option',
    );
    const db = StreamingTimeseries.create('c').configure({}).attach() as StreamingTimeseries;
    await db.connect();
    const error = await testTool.rejectionOf(
      db.range({ measurement: 'cpu', field: 'value', from, to }),
    );
    assert.equal((error as TimeseriesTooManyRowsError).params['maxRows'], 100_000);
    assert.equal(db.read, 100_001);
  });
});

describe('time limits (dsr.10.3)', () => {
  /** A fake driver whose queries never answer, and whose open waits for `openGate`. */
  class HangingTimeseries extends FakeTimeseries {
    /** The clients `open` gave, in order. */
    readonly clients: FakeClient[] = [];

    static override create(name?: string): FakeSetup {
      return new FakeSetup(
        name,
        (settings, n, _library, hooks) => new HangingTimeseries(n, settings, hooks),
        undefined,
      );
    }

    protected override async open(): Promise<FakeClient> {
      const client = await super.open();
      this.clients.push(client);
      return client;
    }

    protected override run<R>(): Promise<TimeseriesResult<R>> {
      return new Promise(() => undefined);
    }
  }

  /** A query that never answers: its error once it ends, `done` if it answers. */
  async function hung(db: FakeTimeseries): Promise<{ outcome: Promise<unknown> }> {
    await db.connect();
    const outcome = db.query('select 1').then(
      () => 'done',
      (e: unknown) => e,
    );
    return { outcome };
  }

  test('[timeseries-t63] a call longer than timeoutMs is TimeseriesTimeoutError; the connection stays up', async () => {
    const db = HangingTimeseries.create('slow').configure({ timeoutMs: 20 }).attach();
    const error = await (await hung(db)).outcome;
    assert.ok(error instanceof TimeseriesTimeoutError);
    testMatch.like(error.params, { connection: 'slow', op: 'query', timeoutMs: 20, $status: 504 });
    assert.equal(db.isConnected, true);
    await db.ping();
  });

  test('[timeseries-t64] without timeoutMs a call has a 5-minute limit; 0 turns it off', async () => {
    vi.useFakeTimers();
    try {
      /** How a call stands after `ms` more: its result, or `pending`. */
      const after = async (call: { outcome: Promise<unknown> }, ms: number): Promise<unknown> => {
        await vi.advanceTimersByTimeAsync(ms);
        return Promise.race([call.outcome, Promise.resolve('pending')]);
      };
      const plain = await hung(HangingTimeseries.create('ceiling').configure({}).attach());
      assert.equal(await after(plain, 299_000), 'pending');
      const late = await after(plain, 1000);
      assert.ok(late instanceof TimeseriesTimeoutError);
      testMatch.like(late.params, { op: 'query', timeoutMs: 300_000 });
      const off = await hung(
        HangingTimeseries.create('no-ceiling').configure({ timeoutMs: 0 }).attach(),
      );
      assert.equal(await after(off, 3_600_000), 'pending');
    } finally {
      vi.useRealTimers();
    }
  });

  test('[timeseries-t65] an open longer than timeoutMs is TimeseriesUnavailableError; the late client is closed', async () => {
    const db = HangingTimeseries.create('late')
      .configure({ timeoutMs: 20 })
      .attach() as HangingTimeseries;
    let release: () => void = () => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const error = await testTool.rejectionOf(db.connect());
    assert.ok(error instanceof TimeseriesUnavailableError);
    testMatch.like(error.params, { op: 'connect', timeoutMs: 20 });
    assert.equal(db.isConnected, false);
    release();
    await vi.waitFor(() => {
      assert.equal(db.clients[0]?.isClosed, true);
    });
    db.openGate = undefined;
    await db.connect();
    assert.equal(db.isConnected, true);
  });
  test('[timeseries-t66] a second connect shares the open in flight; close waits for it and closes its client', async () => {
    const db = HangingTimeseries.create('in-flight').configure({}).attach() as HangingTimeseries;
    let release: () => void = () => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const connecting = db.connect();
    const second = db.connect();
    const closing = db.close();
    release();
    await Promise.all([connecting, second, closing]);
    assert.equal(db.clients.length, 1);
    assert.equal(db.clients[0]?.isClosed, true);
    assert.equal(db.isConnected, false);
  });
  test('[timeseries-t67] timeoutMs is an integer from 0 to 2147483647; a driver keeps its library limits within it', () => {
    for (const timeoutMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      assert.equal(
        testTool.codeOf(() =>
          FakeTimeseries.create('bad-timeout').configure({ timeoutMs }).attach(),
        ),
        'leyyo.timeseries.invalid-option',
        String(timeoutMs),
      );
      timeseries.$testReset();
    }
    /** Shows the limits a driver reads. */
    class LimitTimeseries extends FakeTimeseries {
      static override create(name?: string): FakeSetup {
        return new FakeSetup(
          name,
          (settings, n, _library, hooks) => new LimitTimeseries(n, settings, hooks),
          undefined,
        );
      }

      limits(ms: number): [number, number] {
        return [this.callTimeoutMs, this.withinCall(ms)];
      }
    }
    const limitsOf = (timeoutMs: number | undefined, ms: number): [number, number] =>
      (
        LimitTimeseries.create(`limit-${String(timeoutMs)}-${String(ms)}`)
          .configure({ timeoutMs })
          .attach() as LimitTimeseries
      ).limits(ms);
    testMatch.same(limitsOf(undefined, 60_000), [300_000, 60_000]);
    testMatch.same(limitsOf(10_000, 60_000), [10_000, 10_000]);
    testMatch.same(limitsOf(0, 60_000), [0, 60_000]);
    testMatch.same(limitsOf(2_147_483_647, 60_000), [2_147_483_647, 60_000]);
  });

  test('[timeseries-t68] a driver call that throws at once fails that call; its timer never rejects later', async () => {
    /** Runs a call of its own through runCall. */
    class ExtraTimeseries extends FakeTimeseries {
      static override create(name?: string): FakeSetup {
        return new FakeSetup(
          name,
          (settings, n, _library, hooks) => new ExtraTimeseries(n, settings, hooks),
          undefined,
        );
      }

      extra(): Promise<number> {
        return this.runCall('extra', () => {
          throw new BaseError('thrown at once');
        });
      }
    }
    const db = ExtraTimeseries.create('extra')
      .configure({ timeoutMs: 20 })
      .attach() as ExtraTimeseries;
    await assert.rejects(db.extra());
    // Past the limit: a timer left running would reject with nobody listening.
    await testTool.settle(40);
  });

  test('[timeseries-t69] a late client whose shut throws at once is logged, never the process', async () => {
    /** Its `shut` throws before it returns a promise. */
    class ThrowingShutTimeseries extends HangingTimeseries {
      static override create(name?: string): FakeSetup {
        return new FakeSetup(
          name,
          (settings, n, _library, hooks) => new ThrowingShutTimeseries(n, settings, hooks),
          undefined,
        );
      }

      protected override shut(): Promise<void> {
        throw new BaseError('the client is gone');
      }
    }
    const db = ThrowingShutTimeseries.create('late-throw')
      .configure({ timeoutMs: 20 })
      .attach() as ThrowingShutTimeseries;
    let release: () => void = () => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    assert.ok((await testTool.rejectionOf(db.connect())) instanceof TimeseriesUnavailableError);
    release();
    await vi.waitFor(() => {
      assert.equal(db.clients.length, 1);
    });
    await testTool.settle(10);
  });
});
