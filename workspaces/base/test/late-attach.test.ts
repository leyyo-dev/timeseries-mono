import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  config,
  connections,
  Injectable,
  OnBootstrap,
  OnReady,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { TimeseriesHost, TimeseriesUnavailableError, timeseries } from '@leyyo/timeseries';
import { FakeTimeseries } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  timeseries.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** What the application's hooks of a test do; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void; ready: () => Promise<void> | void } = {
  bootstrap: () => undefined,
  ready: () => undefined,
};

/** An application class whose bootstrap hook runs after `TimeseriesHost` took its list. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [TimeseriesHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }

  @OnReady()
  async use(): Promise<void> {
    await steps.ready();
  }
}

function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source(env, 'env')] });
}

describe('connections attached after the host took its list (record-39)', () => {
  test('[timeseries-t223] a connection attached in a bootstrap hook after the host is opened when eager, known to connections and health-checked', async () => {
    const infra = testTool.infra();
    load();
    let eager: FakeTimeseries | undefined;
    let cold: FakeTimeseries | undefined;
    let wasOpenAtReady: boolean | undefined;
    steps.bootstrap = () => {
      eager = FakeTimeseries.create('late').configure({ eager: true }).attach();
      cold = FakeTimeseries.create('cold').configure({ eager: false }).attach();
    };
    steps.ready = () => {
      wasOpenAtReady = eager?.isConnected;
    };
    const lifecycle = testTool.lifecycle([TimeseriesHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(wasOpenAtReady, true);
      assert.ok(infra.checks.has('timeseries-late'));
      assert.ok(infra.checks.has('timeseries-cold'));
      // The one left for its first use is known, idle, and opens through its connection.
      assert.equal(cold?.isConnected, false);
      const connection = connections.find('timeseries', 'cold');
      assert.equal(connection?.isIdle, true);
      await connection.ensureOpen();
      assert.equal(cold.isConnected, true);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[timeseries-t224] an eager connection attached in a bootstrap hook that cannot open fails the start in connectLate', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => {
      const late = FakeTimeseries.create('late').configure({ eager: true }).attach();
      late.failOpen = new TimeseriesUnavailableError({
        connection: 'late',
        driver: 'fake',
        op: 'connect',
      });
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([TimeseriesHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'TimeseriesHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof TimeseriesUnavailableError, String(error.$causes[0]));
    assert.equal(lifecycle.state, 'failed');
  });

  test('[timeseries-t225] the shutdown closes a connection attached late, and one attached after it is not opened', async () => {
    load();
    let late: FakeTimeseries | undefined;
    steps.bootstrap = () => {
      late = FakeTimeseries.create('late').configure({ eager: true }).attach();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([TimeseriesHost, AppSetup]);
    await lifecycle.start();
    // Attached while the application runs: opened at once when eager.
    const runtime = FakeTimeseries.create('runtime').configure({ eager: true }).attach();
    await testTool.until(() => runtime.isConnected);
    assert.equal(late?.isConnected, true);
    await lifecycle.stop();
    assert.equal(late.isConnected, false);
    assert.equal(runtime.isConnected, false);
    const after = FakeTimeseries.create('after').configure({ eager: true }).attach();
    await testTool.flush();
    assert.equal(after.isConnected, false);
    assert.equal(connections.find('timeseries', 'after'), undefined);
  });
});
