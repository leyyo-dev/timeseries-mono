import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  Logger,
  ServiceUnavailableError,
  sourceHooks,
  type SourceClosed,
  type SourceOpened,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  timeseries,
  type TimeseriesHook,
  type TimeseriesRoot,
  type TimeseriesSettings,
} from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { FakeTimeseries, FakeSetup, type FakeOptions } from './fake.ts';

/** A fake driver built on another repo's driver: it looks for a root connection to share. */
class SharingFake extends FakeTimeseries {
  private readonly _roots: readonly TimeseriesRoot[];

  static share(name: string, roots: readonly TimeseriesRoot[]): FakeSetup {
    return new FakeSetup(name, (settings, n) => new SharingFake(n, settings, roots), undefined);
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<FakeOptions, FakeOptions>,
    roots: readonly TimeseriesRoot[],
  ) {
    super(name, settings);
    this._roots = roots;
  }

  protected override open(): ReturnType<FakeTimeseries['open']> {
    const own: TimeseriesRoot = {
      name: this.name,
      $leyyo: { options: () => ({ host: 'db' }), library: undefined },
    };
    this.shareOf(own, this._roots, 'sql');
    return super.open();
  }
}

afterEach(() => {
  timeseries.$testReset();
  sourceHooks.$testReset();
  vi.restoreAllMocks();
});

describe('hooks of the timeseries connections', () => {
  test('[timeseries-t71] a hook object gets opened and closed with the fields of the connection', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const hook: TimeseriesHook = {
      opened: (e) => {
        opened.push(e);
      },
      closed: (e) => {
        closed.push(e);
      },
    };
    timeseries.hook(hook);
    const db = TimeseriesMemory.create('reports').configure({}).attach();
    await db.connect();
    await testTool.flush();
    assert.equal(opened.length, 1);
    testMatch.like(opened[0], {
      area: 'timeseries',
      tech: 'memory',
      name: 'reports',
      given: 'options',
      hasNative: false,
    });
    assert.match(opened[0]?.driver ?? '', /TimeseriesMemory$/);
    assert.equal(opened[0]?.sharedWith, undefined);
    assert.ok(!Number.isNaN(Date.parse(opened[0]?.openedAt ?? '')));
    assert.equal(closed.length, 0);

    await db.close();
    await testTool.flush();
    assert.equal(closed.length, 1);
    testMatch.like(closed[0], { area: 'timeseries', tech: 'memory', name: 'reports' });
    assert.ok((closed[0]?.openMs ?? NaN) >= 0);
    assert.ok(!Number.isNaN(Date.parse(closed[0]?.closedAt ?? '')));
  });

  test('[timeseries-t72] a connection that shares a root connection names it in sharedWith', async () => {
    const opened: SourceOpened[] = [];
    timeseries.hook({ opened: (e) => void opened.push(e) });
    const root: TimeseriesRoot = {
      name: 'reports',
      $leyyo: { options: () => ({ host: 'db' }), library: undefined },
    };
    const other: TimeseriesRoot = {
      name: 'other',
      $leyyo: { options: () => ({ host: 'elsewhere' }), library: undefined },
    };
    const sharing = SharingFake.share('sharing', [other, root]).configure({}).attach();
    const alone = SharingFake.share('alone', [other]).configure({}).attach();
    await sharing.connect();
    await alone.connect();
    await testTool.flush();
    testMatch.same(opened.find((e) => e.name === 'sharing')?.sharedWith, {
      area: 'sql',
      name: 'reports',
    });
    assert.equal(opened.find((e) => e.name === 'alone')?.sharedWith, undefined);
  });

  test('[timeseries-t180] hooks are never awaited by connect or close; a failing one is logged and dropped', async () => {
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    // A hook that never settles: connect and close still end.
    timeseries.hook({ opened: () => new Promise<void>(() => undefined), closed: () => undefined });
    const failure = new ServiceUnavailableError();
    timeseries.hook({
      opened: () => {
        throw failure;
      },
      closed: () => Promise.reject(failure),
    });
    const db = TimeseriesMemory.create('hooked').configure({}).attach();
    await db.connect();
    assert.equal(db.isConnected, true);
    await db.close();
    assert.equal(db.isConnected, false);
    await testTool.settle();
    assert.ok(warn.mock.calls.length >= 2);
    for (const call of warn.mock.calls) {
      assert.equal(call[0], 'a hook failed');
    }
  });
});
