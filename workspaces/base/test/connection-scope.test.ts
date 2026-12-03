import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, Field, testResets, type HookSet } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  TimeseriesConnectionScopeItems,
  TimeseriesHost,
  TimeseriesSetup,
  timeseries,
  type TimeseriesConnectionScope,
  type TimeseriesHook,
  type TimeseriesOptions,
  type TimeseriesSettings,
} from '@leyyo/timeseries';
import { TimeseriesMemory, type TimeseriesMemoryOptions } from '@leyyo/timeseries/testing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

afterEach(async () => {
  connections.$testReset();
  timeseries.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

@Config('timeseries.test.ScopedMemoryConfig', {
  prefix: 'TIMESERIES_SCOPED_MEMORY',
  onDemand: true,
})
class ScopedMemoryConfig implements TimeseriesOptions {
  @Field('leyyo.core.Integer')
  timeoutMs!: number;
}

/**
 * A memory database with a config whose options ask for a client per request, as a driver that
 * turns its config's values (`toOptions`) might.
 */
class ScopedMemory extends TimeseriesMemory {
  static scoped(
    name?: string,
  ): TimeseriesSetup<ScopedMemory, TimeseriesMemoryOptions, ScopedMemoryConfig> {
    return new TimeseriesSetup<ScopedMemory, TimeseriesMemoryOptions, ScopedMemoryConfig>(
      name,
      (settings, n, _library, hooks) => new ScopedMemory(n, settings, hooks),
      ScopedMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesMemoryOptions, ScopedMemoryConfig>,
    hooks: HookSet<TimeseriesHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override toOptions(values: TimeseriesMemoryOptions): TimeseriesMemoryOptions {
    return { timeoutMs: values.timeoutMs, connectionScope: 'request' };
  }
}

/** A memory database that opens a client per request, as an edge driver would. */
class EdgeMemory extends TimeseriesMemory {
  static edge(name?: string): TimeseriesSetup<EdgeMemory, TimeseriesMemoryOptions> {
    return new TimeseriesSetup<EdgeMemory, TimeseriesMemoryOptions>(
      name,
      (settings, n, _library, hooks) => new EdgeMemory(n, settings, hooks),
      undefined,
    );
  }

  protected override get connectionScopes(): readonly TimeseriesConnectionScope[] {
    return ['process', 'request'];
  }
}

describe('connection scope', () => {
  test('[timeseries-t165] a connection runs for the process; a driver without request refuses it at attach, or at start from a config; the lazy open stays', async () => {
    config.load({ sources: [testTool.source()] });
    const main = TimeseriesMemory.create('main').configure({}).attach();
    const given = TimeseriesMemory.create('given')
      .configure({ connectionScope: 'process', eager: false })
      .attach();
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    // The scope does not change when a connection opens (dsr.3.8): read at start, opened on use.
    const host = new TimeseriesHost();
    await host.connect();
    assert.equal(main.isConnected, true);
    assert.equal(given.isConnected, false);
    await given.ping();
    assert.equal(given.isConnected, true);
    await host.close();
    assert.equal(
      testTool.codeOf(() =>
        TimeseriesMemory.create('edge').configure({ connectionScope: 'request' }).attach(),
      ),
      'leyyo.timeseries.unsupported-scope',
    );

    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    ScopedMemory.scoped().configure(ScopedMemoryConfig).attach();
    config.load({ sources: [testTool.source({ TIMESERIES_SCOPED_MEMORY_TIMEOUT_MS: '1000' })] });
    assert.equal(
      await testTool.rejectionCodeOf(new TimeseriesHost().connect()),
      'leyyo.timeseries.unsupported-scope',
    );
  });

  test('[timeseries-t166] a driver that runs per request takes the request scope, never eager; every scope has a text', async () => {
    config.load({ sources: [testTool.source()] });
    const edge = EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    assert.equal(edge.connectionScope, 'request');
    const host = new TimeseriesHost();
    await host.connect();
    // The memory database is eager by default; with the request scope it still opens on use.
    assert.equal(edge.isConnected, false);
    await edge.ping();
    assert.equal(edge.isConnected, true);
    await host.close();

    // Never eager with the request scope: `eager: true` is refused at attach,
    // `TIMESERIES_EAGER` at start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeMemory.edge('eager').configure({ connectionScope: 'request', eager: true }).attach(),
      ),
      'leyyo.timeseries.eager-request',
    );
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    config.load({ sources: [testTool.source({ TIMESERIES_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new TimeseriesHost().connect()),
      'leyyo.timeseries.eager-request',
    );

    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.timeseries.TimeseriesConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...TimeseriesConnectionScopeItems].sort());
  });
});
