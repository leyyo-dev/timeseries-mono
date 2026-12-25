import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, DeveloperError, Field, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  TimeseriesHost,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
  timeseries,
} from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { FakeSetup, FakeTimeseries, type FakeOptions } from './fake.ts';

/** A config of the fake driver, `TIMESERIES_FAKE_*`, to give a connection a wrong config. */
@Config('leyyo.timeseries.test.FakeLazyConfig', { prefix: 'TIMESERIES_FAKE', onDemand: true })
class FakeLazyConfig implements FakeOptions {
  /** `TIMESERIES_FAKE_TIMEOUT_MS`. */
  @Field('leyyo.core.Integer | undefined')
  timeoutMs: number | undefined;
}

/** The fake driver with a config, `TIMESERIES_FAKE_*`. */
class ConfiguredFake extends FakeTimeseries {
  static override create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new ConfiguredFake(n, settings, hooks),
      FakeLazyConfig,
    );
  }
}

afterEach(async () => {
  connections.$testReset();
  timeseries.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('a connection opened on its first call', () => {
  test('[timeseries-t160] the config of a connection that opens later is read and checked at start', async () => {
    // The config is read at start, also for a connection that opens later.
    config.load({ sources: [testTool.source({ TIMESERIES_FAKE_WRONG_TIMEOUT_MS: '-1' })] });
    ConfiguredFake.create('wrong').configure(FakeLazyConfig).attach();
    const wrong = await testTool.rejectionOf(new TimeseriesHost().connect());
    assert.ok(wrong instanceof DeveloperError);
    assert.throws(
      () => {
        throw wrong;
      },
      testMatch.error({ code: 'leyyo.timeseries.invalid-option' }),
    );
    assert.equal(timeseries.get('wrong').isConnected, false);
  });

  test('[timeseries-t161] eager, the memory default and TIMESERIES_EAGER decide what opens at start; the area key wins; a lazy memory database opens on its first call; connect() of an idle one opens it through its state', async () => {
    config.load({ sources: [testTool.source()] });
    const eager = FakeTimeseries.create('eager').configure({ eager: true }).attach();
    const memory = TimeseriesMemory.create('memory').configure({}).attach();
    const quiet = TimeseriesMemory.create('quiet').configure({ eager: false }).attach();
    const manual = FakeTimeseries.create('manual').configure({}).attach();
    const host = new TimeseriesHost();
    await host.connect();
    assert.equal(eager.isConnected, true);
    assert.equal(memory.isConnected, true);
    assert.equal(memory.native.select({ measurement: 'cpu' }).length, 0);
    assert.equal(quiet.isConnected, false);
    assert.throws(() => quiet.native, testMatch.error({ code: 'leyyo.timeseries.not-open' }));
    await quiet.ping();
    assert.equal(quiet.isConnected, true);
    await manual.connect();
    assert.equal(manual.isConnected, true);
    assert.equal(connections.find('timeseries', 'manual')?.isIdle, false);
    await host.close();
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    // TIMESERIES_EAGER=false wins over eager and the memory default ...
    config.load({ sources: [testTool.source({ TIMESERIES_EAGER: 'false' })] });
    const forced = FakeTimeseries.create('forced').configure({ eager: true }).attach();
    const plain = TimeseriesMemory.create('plain').configure({}).attach();
    const off = new TimeseriesHost();
    await off.connect();
    assert.equal(forced.isConnected, false);
    assert.equal(plain.isConnected, false);
    await off.close();
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    // ... and TIMESERIES_EAGER=true over a connection's own `eager: false`.
    config.load({ sources: [testTool.source({ TIMESERIES_EAGER: 'true' })] });
    const kept = FakeTimeseries.create('kept').configure({ eager: false }).attach();
    const on = new TimeseriesHost();
    await on.connect();
    assert.equal(kept.isConnected, true);
    await on.close();
  });
});

describe('an aborted open', () => {
  test('[timeseries-t251] a caller that joins an open in flight waits no longer than its own signal; the open goes on', async () => {
    const db = FakeTimeseries.create('joined').configure({}).attach();
    const gate = Promise.withResolvers<undefined>();
    db.openGate = gate.promise;
    const first = db.connect();
    await testTool.settle(1);
    await assert.rejects(db.connect(AbortSignal.timeout(20)), TimeseriesUnavailableError);
    await assert.rejects(db.connect(AbortSignal.abort()), TimeseriesUnavailableError);
    gate.resolve(undefined);
    await first;
    assert.equal(db.opened.length, 1);
    await db.close();
  });

  test('[timeseries-t238] an open its caller aborts fails at once, so the next connect opens again; the late client is closed', async () => {
    const db = FakeTimeseries.create('aborted').configure({}).attach();
    let release = (): void => undefined;
    db.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const connecting = db.connect(controller.signal);
    // The open is on its way.
    await testTool.settle(1);
    controller.abort();
    await assert.rejects(connecting, TimeseriesUnavailableError);
    db.openGate = undefined;
    // Aborted before it begins: nothing is opened.
    await assert.rejects(db.connect(controller.signal), TimeseriesUnavailableError);
    assert.equal(db.opened.length, 0);
    await db.connect(new AbortController().signal);
    const live = db.native;
    release();
    await testTool.settle(5);
    assert.equal(db.native, live);
    assert.deepEqual(
      db.opened.map((c) => c.isClosed),
      [false, true],
    );
    await db.close();
  });

  test('[timeseries-t239] the deadline of a shared first open reaches the driver, and the next call opens again', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const db = FakeTimeseries.create('hung').configure({}).attach();
    const host = new TimeseriesHost();
    await host.connect();
    db.openGate = new Promise<void>(() => undefined);
    await assert.rejects(db.ping());
    db.openGate = undefined;
    // The aborted open settles in the driver a few steps after its callers got their error.
    await new Promise((resolve) => setImmediate(resolve));
    await db.ping();
    assert.equal(db.opened.length, 1);
    await host.close();
  });
});

describe('a write that ran out of its time', () => {
  test('[timeseries-t240] the batches after the one it waited for stay unsent, and the driver is told', async () => {
    config.load({ sources: [testTool.source()] });
    const db = FakeTimeseries.create('late')
      .configure({ maxBatchPoints: 1, timeoutMs: 30 })
      .attach();
    await db.connect();
    const gate = Promise.withResolvers<undefined>();
    db.appendGate = gate.promise;
    const point = { measurement: 'cpu', fields: { value: 1 } };
    await assert.rejects(db.write([point, point, point]), TimeseriesTimeoutError);
    assert.deepEqual(db.timedOut, ['write']);
    gate.resolve(undefined);
    await testTool.settle(5);
    assert.equal(db.native.batches.length, 1);
    await db.close();
  });
});

describe('the points fill makes', () => {
  const minute = 60_000;
  const range = {
    measurement: 'cpu',
    field: 'value',
    from: new Date(0),
    to: new Date(100 * minute),
    groupBy: ['host'],
    aggregate: { fn: 'avg', everyMs: minute, fill: 0 },
  } as const;

  test('[timeseries-t241] maxRows holds for all series together, after limit', async () => {
    config.load({ sources: [testTool.source()] });
    const db = FakeTimeseries.create('sparse').configure({ maxRows: 150 }).attach();
    await db.connect();
    db.native.rows = ['a', 'b'].map((host) => ({
      time: new Date(5 * minute),
      value: 1,
      tags: { host },
    }));
    await assert.rejects(db.range(range), TimeseriesTooManyRowsError);
    for (const order of ['asc', 'desc'] as const) {
      const cut = await db.range({ ...range, order, limit: 10 });
      assert.deepEqual(
        cut.map((s) => s.points.length),
        [10, 10],
      );
      const first = order === 'asc' ? 0 : 99 * minute;
      assert.equal(cut[0]?.points[0]?.time.getTime(), first);
    }
    await db.close();
  });
});
