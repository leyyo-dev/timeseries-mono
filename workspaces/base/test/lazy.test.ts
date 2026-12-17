import { afterEach, describe, test } from 'vitest';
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
