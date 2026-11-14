import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourceHooks, type SourceClosed, type SourceOpened } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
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

describe('[9.1] hooks of the timeseries connections', () => {
  it('[9.1.1] a hook object gets opened and closed with the fields of the connection', async () => {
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
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      area: 'timeseries',
      tech: 'memory',
      name: 'reports',
      given: 'options',
      hasNative: false,
    });
    expect(opened[0]?.driver).toMatch(/TimeseriesMemory$/);
    expect(opened[0]?.sharedWith).toBeUndefined();
    expect(Date.parse(opened[0]?.openedAt ?? '')).not.toBeNaN();
    expect(closed).toHaveLength(0);

    await db.close();
    await testTool.flush();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'timeseries', tech: 'memory', name: 'reports' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(closed[0]?.closedAt ?? '')).not.toBeNaN();
  });

  it('[9.1.6] a connection that shares a root connection names it in sharedWith', async () => {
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
    expect(opened.find((e) => e.name === 'sharing')?.sharedWith).toEqual({
      area: 'sql',
      name: 'reports',
    });
    expect(opened.find((e) => e.name === 'alone')?.sharedWith).toBeUndefined();
  });
});
