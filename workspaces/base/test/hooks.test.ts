import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DeveloperError,
  HookSet,
  sourceHooks,
  type HookTransport,
  type SourceClosed,
  type SourceOpened,
} from '@leyyo/core';
import {
  timeseries,
  type TimeseriesHook,
  type TimeseriesRoot,
  type TimeseriesSettings,
} from '@leyyo/timeseries';
import { TimeseriesMemory } from '@leyyo/timeseries/testing';
import { FakeTimeseries, FakeSetup, type FakeOptions } from './fake.ts';

/** Lets the hooks, which run after the work without being awaited, finish. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A transport that keeps what it was sent. */
function recordingTransport(sent: { channel: string; data: object }[]): HookTransport {
  return {
    send: (channel, data) => {
      sent.push({ channel, data });
      return Promise.resolve();
    },
    request: () => Promise.reject(new Error('not used')),
    consume: () => Promise.resolve(() => Promise.resolve()),
  };
}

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
    await flush();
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
    await flush();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'timeseries', tech: 'memory', name: 'reports' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(closed[0]?.closedAt ?? '')).not.toBeNaN();
  });

  it('[9.1.2] a transport gets the events on timeseries.opened and timeseries.closed', async () => {
    const sent: { channel: string; data: object }[] = [];
    timeseries.hook(recordingTransport(sent));
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.close();
    await flush();
    expect(sent.map((s) => s.channel)).toEqual(['timeseries.opened', 'timeseries.closed']);
    expect(sent[0]?.data).toMatchObject({ area: 'timeseries', tech: 'memory', name: 'main' });
    expect(sent[1]?.data).toMatchObject({ area: 'timeseries', tech: 'memory', name: 'main' });
  });

  it('[9.1.3] without a hook nothing is built', async () => {
    // The base asks whether a hook would take the event (`isIdle`); only `emit` builds one.
    const descriptor = Object.getOwnPropertyDescriptor(HookSet.prototype, '$leyyo');
    let emitted = 0;
    vi.spyOn(HookSet.prototype, '$leyyo', 'get').mockImplementation(function (
      this: HookSet<TimeseriesHook>,
    ) {
      const view = descriptor?.get?.call(this) as HookSet<TimeseriesHook>['$leyyo'];
      return {
        ...view,
        isIdle: (scope) => view.isIdle(scope),
        emit: (...args: Parameters<typeof view.emit>) => {
          emitted += 1;
          view.emit(...args);
        },
      };
    });
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await db.close();
    await flush();
    expect(emitted).toBe(0);
  });

  it('[9.1.4] a failing hook or transport fails neither connect nor close', async () => {
    timeseries.hook({
      opened: () => {
        throw new Error('hook down');
      },
      closed: () => Promise.reject(new Error('hook down')),
    });
    timeseries.hook({
      send: () => Promise.reject(new Error('transport down')),
      request: () => Promise.reject(new Error('not used')),
      consume: () => Promise.resolve(() => Promise.resolve()),
    });
    const db = TimeseriesMemory.create().configure({}).attach();
    await expect(db.connect()).resolves.toBeUndefined();
    expect(db.isConnected).toBe(true);
    await expect(db.close()).resolves.toBeUndefined();
    await flush();
  });

  it('[9.1.5] $testReset forgets the hooks', async () => {
    const opened: SourceOpened[] = [];
    timeseries.hook({ opened: (e) => void opened.push(e) });
    timeseries.$testReset();
    const db = TimeseriesMemory.create().configure({}).attach();
    await db.connect();
    await flush();
    expect(opened).toHaveLength(0);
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
    await flush();
    expect(opened.find((e) => e.name === 'sharing')?.sharedWith).toEqual({
      area: 'sql',
      name: 'reports',
    });
    expect(opened.find((e) => e.name === 'alone')?.sharedWith).toBeUndefined();
  });
});

describe('[9.2] hooks of one connection', () => {
  /** A hook that keeps the names of the connections it was told opened. */
  const recorder = (): { names: string[]; hook: TimeseriesHook } => {
    const names: string[] = [];
    return { names, hook: { opened: (e) => void names.push(e.name) } };
  };

  it('[9.2.1] a connection with its own hook sends to it and not to the hook of the pool', async () => {
    const own = recorder();
    const area = recorder();
    timeseries.hook(area.hook);
    const db = TimeseriesMemory.create('reports').configure({}).hook(own.hook).attach();
    await db.connect();
    await flush();
    expect(own.names).toEqual(['reports']);
    expect(area.names).toEqual([]);
  });

  it('[9.2.2] another connection without its own hook still sends to the hook of the pool', async () => {
    const own = recorder();
    const area = recorder();
    timeseries.hook(area.hook);
    const withOwn = TimeseriesMemory.create('reports').configure({}).hook(own.hook).attach();
    const plain = TimeseriesMemory.create('metrics').configure({}).attach();
    await withOwn.connect();
    await plain.connect();
    await flush();
    expect(own.names).toEqual(['reports']);
    expect(area.names).toEqual(['metrics']);
  });

  it('[9.2.3] a hook of the pool with override takes the events and the own hook is skipped', async () => {
    const own = recorder();
    const area = recorder();
    timeseries.hook(area.hook, { override: true });
    const db = TimeseriesMemory.create('reports').configure({}).hook(own.hook).attach();
    await db.connect();
    await flush();
    expect(area.names).toEqual(['reports']);
    expect(own.names).toEqual([]);
  });

  it('[9.2.4] a hook of every data source reaches a time series connection', async () => {
    const every = recorder();
    sourceHooks.hook(every.hook);
    const db = TimeseriesMemory.create('reports').configure({}).attach();
    await db.connect();
    await flush();
    expect(every.names).toEqual(['reports']);
  });

  it('[9.2.5] several own hooks each get the events, also closed', async () => {
    const first: string[] = [];
    const second: string[] = [];
    const db = TimeseriesMemory.create('reports')
      .configure({})
      .hook({ opened: () => void first.push('opened'), closed: () => void first.push('closed') })
      .hook({ opened: () => void second.push('opened'), closed: () => void second.push('closed') })
      .attach();
    await db.connect();
    await db.close();
    await flush();
    expect(first).toEqual(['opened', 'closed']);
    expect(second).toEqual(['opened', 'closed']);
  });

  it('[9.2.6] .hook after attach is refused', () => {
    const setup = TimeseriesMemory.create('reports').configure({});
    setup.attach();
    let caught: unknown;
    try {
      setup.hook(recorder().hook);
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof DeveloperError ? caught.code : undefined).toBe(
      'leyyo.timeseries.attached',
    );
  });
});
