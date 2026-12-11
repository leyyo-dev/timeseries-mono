import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, DeveloperError, Field, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { TimeseriesHost, timeseries } from '@leyyo/timeseries';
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
  test('[timeseries-t160] stays idle at start (UP in its health check without a ping while optional; a required one is opened by its check), opens on its first call once for concurrent calls; a wrong config still stops the start', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source()] });
    const lazy = FakeTimeseries.create('lazy').configure({}).optional().attach();
    const needed = FakeTimeseries.create('needed').configure({}).attach();
    let release: () => void = () => undefined;
    lazy.openGate = new Promise((resolve) => {
      release = resolve;
    });
    const host = new TimeseriesHost();
    await host.connect();
    try {
      assert.equal(lazy.direction, 'outbound');
      assert.equal(lazy.$leyyo.isEager(), false);
      assert.equal(lazy.isConnected, false);
      assert.equal(lazy.opens, 0);
      assert.equal(connections.find('timeseries', 'lazy')?.isIdle, true);
      assert.throws(() => lazy.native, testMatch.error({ code: 'leyyo.timeseries.not-open' }));
      // The health check of an idle optional connection is UP and opens nothing.
      const check = infra.checks.get('timeseries-lazy');
      assert.notEqual(check, undefined);
      const ping = vi.spyOn(lazy, 'ping');
      testMatch.like(await check?.check(new AbortController().signal), {
        status: 'UP',
        details: { connection: 'idle' },
      });
      assert.equal(ping.mock.calls.length, 0);
      assert.equal(lazy.opens, 0);
      // Two first calls at once share one open.
      const first = lazy.query('SELECT 1');
      const second = lazy.write([{ measurement: 'cpu', fields: { value: 1 } }]);
      release();
      testMatch.same(await Promise.all([first, second]), [{ rows: [] }, undefined]);
      assert.equal(lazy.opens, 1);
      assert.equal(lazy.isConnected, true);
      assert.equal(lazy.native.batches.length, 1);
      assert.equal(connections.find('timeseries', 'lazy')?.isIdle, false);
      // Opened, the check runs the ping.
      await check?.check(new AbortController().signal);
      assert.equal(ping.mock.calls.length, 1);
      // A required connection left idle is opened by its check, so a server that is down reads
      // DOWN before the first call.
      assert.equal(needed.opens, 0);
      const neededCheck = infra.checks.get('timeseries-needed');
      assert.ok(neededCheck !== undefined);
      // The check resolves (UP) with what the ping gives, nothing.
      assert.equal(await neededCheck.check(new AbortController().signal), undefined);
      assert.equal(needed.opens, 1);
      assert.equal(needed.isConnected, true);
    } finally {
      await host.close();
    }
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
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
