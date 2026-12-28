import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  config,
  OnBootstrap,
  OnReady,
  Injectable,
  logger,
  connections,
  developerWarnings,
  Logger,
  tasks,
  type DeveloperError,
  type HookSet,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  TimeseriesHost,
  timeseries,
  type TimeseriesBase,
  type TimeseriesHook,
  type TimeseriesSettings,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import {
  TimeseriesMemory,
  TimeseriesMemorySetup,
  type TimeseriesMemoryOptions,
} from '@leyyo/timeseries/testing';
import { locks } from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';
import { MigrateLeaseLostError } from '@leyyo/migrate';
import {
  TIMESERIES_MIGRATE_HISTORY_KEY,
  timeseriesMigrate,
  TimeseriesMigrateHost,
  TimeseriesMigrateTarget,
  timeseriesMigrations,
  timeseriesPolicies,
  TimeseriesSeedHost,
  timeseriesSeeds,
} from '@leyyo/timeseries-migrate';

/** The kinds of records a test database keeps. */
type Kind = 'atomic' | 'plain' | 'none';

/** A memory database without records, as VictoriaMetrics. */
class BareMemory extends TimeseriesMemory {
  protected override readonly keepsRecordsInProcess: boolean = false;

  static override create(name?: string): TimeseriesMemorySetup {
    return new TimeseriesMemorySetup(
      name,
      (settings, n, _library, hooks) => new BareMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesMemoryOptions, TimeseriesMemoryOptions>,
    hooks?: HookSet<TimeseriesHook>,
  ) {
    super(name, settings, hooks);
  }
}

/** A memory database with plain records only, as InfluxDB and QuestDB. */
class PlainMemory extends BareMemory {
  private readonly _plain = new Map<string, string>();

  static override create(name?: string): TimeseriesMemorySetup {
    return new TimeseriesMemorySetup(
      name,
      (settings, n, _library, hooks) => new PlainMemory(n, settings, hooks),
      undefined,
    );
  }

  protected override readRecord(_native: unknown, key: string): Promise<string | undefined> {
    return Promise.resolve(this._plain.get(key));
  }

  protected override writeRecord(_native: unknown, key: string, value: string): Promise<void> {
    this._plain.set(key, value);
    return Promise.resolve();
  }
}

/**
 * A memory database whose atomic records go through its client, as PostgreSQL, MongoDB and Redis
 * keep them: reading one opens a connection left for its first call.
 */
class ClientRecordMemory extends BareMemory {
  private readonly _records = new Map<string, string>();

  static override create(name?: string): TimeseriesMemorySetup {
    return new TimeseriesMemorySetup(
      name,
      (settings, n, _library, hooks) => new ClientRecordMemory(n, settings, hooks),
      undefined,
    );
  }

  protected override readRecord(_native: unknown, key: string): Promise<string | undefined> {
    return Promise.resolve(this._records.get(key));
  }

  protected override writeRecordIf(
    _native: unknown,
    key: string,
    expected: string | undefined,
    next: string | undefined,
  ): Promise<boolean> {
    if (this._records.get(key) !== expected) {
      return Promise.resolve(false);
    }
    if (next === undefined) {
      this._records.delete(key);
    } else {
      this._records.set(key, next);
    }
    return Promise.resolve(true);
  }
}

/** An open memory database: the battery readings of Velo's rental e-bikes. */
async function batteries(kind: Kind = 'atomic', name?: string): Promise<TimeseriesBase> {
  const setup = (
    kind === 'atomic' ? TimeseriesMemory : kind === 'plain' ? PlainMemory : BareMemory
  ).create(name);
  const db = setup.configure({}).attach();
  await db.connect();
  return db;
}

/** A migration that notes it ran. */
function retentionMigration(ran: string[], version = 1): void {
  timeseriesMigrations.define({
    connection: 'main',
    version,
    name: `retention-${String(version)}`,
    up: () => {
      ran.push(String(version));
      return Promise.resolve();
    },
  });
}

beforeEach(() => {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
  locks.attachMemory();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.allSettled(timeseries.list().map((d) => d.close()));
  connections.$testReset();
  timeseries.$testReset();
  timeseriesMigrations.$testReset();
  timeseriesSeeds.$testReset();
  config.$testReset();
  locks.$testReset();
});

describe('a database with atomic records', () => {
  test('[timeseries-t91] steps run once, by version, recorded in the history record', async () => {
    const db = await batteries();
    const ran: string[] = [];
    retentionMigration(ran, 2);
    retentionMigration(ran, 1);
    const [report] = await timeseriesMigrate.migrate();
    assert.equal(report?.area, 'timeseries');
    testMatch.same(ran, ['1', '2']);
    testMatch.same((await timeseriesMigrate.migrate())[0]?.applied, []);
    const history = JSON.parse(
      (await db.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY)) ?? '{}',
    ) as Record<string, { name: string }>;
    testMatch.same(Object.keys(history).sort(), ['migration:1', 'migration:2']);
    // The lock is freed after the run.
    assert.notEqual(await locks.tryAcquire('migrate:memory/main'), undefined);
  });

  test('[timeseries-t171] the run holds migrate:<tech>/<name> of the lock store: it waits for another pod, and takes the lock of a dead one once its lease ends', async () => {
    locks.$testReset();
    const clock = fakeLockClock(1_000_000);
    locks.attachMemory('main', { clock });
    await batteries();
    // A pod that died while it held the lock: its lease is never renewed.
    assert.notEqual(await locks.tryAcquire('migrate:memory/main', { leaseMs: 90_000 }), undefined);
    const ran: string[] = [];
    retentionMigration(ran);
    const run = timeseriesMigrate.migrate();
    await sleep(100);
    testMatch.same(ran, []);
    clock.advance(90_001);
    await run;
    testMatch.same(ran, ['1']);
  });

  test('[timeseries-t93] seeds of DEPLOY_ENV on the databases named, and the tasks of the area', async () => {
    await batteries();
    await batteries('atomic', 'fleet');
    const seeded: string[] = [];
    timeseriesSeeds.define({
      connection: 'fleet',
      environments: ['test'],
      version: 1,
      name: 'demo-readings',
      run: (db) => {
        seeded.push(db.name);
        return Promise.resolve();
      },
    });
    const reports = await timeseriesMigrate.seed(['--memory', 'fleet']);
    assert.equal(reports.length, 1);
    testMatch.same(seeded, ['fleet']);
    assert.ok(tasks.find('timeseries.migrate') !== undefined);
    assert.ok(tasks.find('timeseries.seed') !== undefined);
  });
});

describe('a database with plain records or none', () => {
  test('[timeseries-t94] plain records: only from a task, the history written plainly', async () => {
    const db = await batteries('plain');
    assert.equal(db.hasRecords, false);
    assert.equal(db.hasPlainRecords, true);
    const ran: string[] = [];
    retentionMigration(ran);
    const refused = await testTool.rejectionOf(timeseriesMigrate.migrate());
    assert.equal((refused as DeveloperError).code, 'leyyo.timeseries.migrate.task-only');
    testMatch.same(ran, []);
    vi.spyOn(tasks, 'isTask', 'get').mockReturnValue(true);
    const [report] = await timeseriesMigrate.migrate();
    testMatch.same(
      report?.applied.map((a) => a.name),
      ['retention-1'],
    );
    testMatch.same((await timeseriesMigrate.migrate())[0]?.applied, []);
    assert.ok((await db.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY))?.includes('"migration:1"'));
  });

  test('[timeseries-t95] no records (VictoriaMetrics): refused, also from a task', async () => {
    const db = await batteries('none');
    assert.equal(db.hasPlainRecords, false);
    retentionMigration([]);
    vi.spyOn(tasks, 'isTask', 'get').mockReturnValue(true);
    const refused = await testTool.rejectionOf(timeseriesMigrate.migrate());
    assert.equal((refused as DeveloperError).code, 'leyyo.timeseries.no-records');
  });
});

describe('retention and downsampling steps', () => {
  test('[timeseries-t188] a migration sets the retention and a downsampling rule of the database, once', async () => {
    const db = (await batteries()) as TimeseriesMemory;
    const days = 86_400_000;
    let runs = 0;
    timeseriesMigrations.define({
      connection: 'main',
      version: 1,
      name: 'battery-policies',
      up: async (d) => {
        runs++;
        await timeseriesPolicies.retain(d, { measurement: 'battery', keepMs: 30 * days });
        await timeseriesPolicies.downsample(d, {
          measurement: 'battery',
          into: 'battery_1h',
          fields: ['charge'],
          fn: 'avg',
          everyMs: 3_600_000,
          tags: ['bike'],
          keepMs: 365 * days,
        });
      },
    });
    await timeseriesMigrate.migrate();
    await timeseriesMigrate.migrate();
    assert.equal(runs, 1);
    testMatch.same(db.native.retentions(), { battery: 30 * days });
    testMatch.same(
      db.native.downsamplings().map((r) => [r.into, r.fn, r.keepMs]),
      [['battery_1h', 'avg', 365 * days]],
    );
  });

  test('[timeseries-t189] a policy the database refuses fails the step, which stays unrecorded', async () => {
    const db = await batteries();
    timeseriesMigrations.define({
      connection: 'main',
      version: 1,
      name: 'battery-retention',
      up: (d) => timeseriesPolicies.retain(d, { measurement: 'battery', keepMs: -1 }),
    });
    const refused = await testTool.rejectionOf(timeseriesMigrate.migrate());
    assert.equal((refused as DeveloperError).code, 'leyyo.timeseries.invalid-policy');
    assert.equal(await db.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY), undefined);
  });
});

describe('a history written by another runner', () => {
  test('[timeseries-t159] a lost compare of the history stops the run; nothing is taken as recorded', async () => {
    const db = await batteries();
    const ran: string[] = [];
    retentionMigration(ran, 1);
    retentionMigration(ran, 2);
    const other = JSON.stringify({
      'migration:1': {
        name: 'other',
        checksum: null,
        appliedAt: '2026-11-26T00:00:00.000Z',
        durationMs: 1,
      },
    });
    const write = db.setRecordIf.bind(db);
    vi.spyOn(db, 'setRecordIf').mockImplementation(async (key, expected, value) => {
      if (key === TIMESERIES_MIGRATE_HISTORY_KEY && value !== other) {
        // Another runner records the step between this run's read and its write.
        await write(key, expected, other);
      }
      return write(key, expected, value);
    });
    const failure = await testTool.rejectionOf(timeseriesMigrate.migrate());
    assert.ok(failure instanceof MigrateLeaseLostError);
    // The next step never ran, and the other runner's history stands as it wrote it.
    testMatch.same(ran, ['1']);
    assert.equal(await db.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY), other);
  });
});

/**
 * A memory database that cannot open while its name is in `FlakyMemory.down`: a server that is
 * down. Its records go through its client, so the read of the history opens it.
 */
class FlakyMemory extends ClientRecordMemory {
  static readonly down = new Set<string>();

  static override create(name?: string): TimeseriesMemorySetup {
    return new TimeseriesMemorySetup(
      name,
      (settings, n, _library, hooks) => new FlakyMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: TimeseriesSettings<TimeseriesMemoryOptions, TimeseriesMemoryOptions>,
    hooks: HookSet<TimeseriesHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override open(): ReturnType<TimeseriesMemory['open']> {
    return FlakyMemory.down.has(this.name)
      ? Promise.reject(
          new TimeseriesUnavailableError({
            connection: this.name,
            driver: this.tech,
            op: 'connect',
          }),
        )
      : super.open();
  }
}

describe('the migrations at start', () => {
  test('[timeseries-t215] without TIMESERIES_MIGRATE_ON_START the host reads the history without the lock and warns of steps the code lacks; a missing history stays missing', async () => {
    const db = await batteries();
    const plain = await batteries('plain', 'plain');
    const bare = await batteries('none', 'bare');
    const ran: string[] = [];
    retentionMigration(ran);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    // No history yet: nothing to warn about, nothing applied, nothing written.
    await new TimeseriesMigrateHost().migrate();
    testMatch.same(ran, []);
    assert.equal(warn.mock.calls.length, 0);
    assert.equal(await db.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY), undefined);
    testMatch.same(await new TimeseriesMigrateTarget(plain).applied(), []);
    assert.equal(await plain.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY), undefined);
    // VictoriaMetrics keeps no history: nothing to read, and no refusal.
    testMatch.same(await new TimeseriesMigrateTarget(bare).applied(), []);
    retentionMigration(ran, 2);
    await timeseriesMigrate.migrate(['--memory']);
    // A pod of an older image knows step 1 only; another pod holds the lock, which the check
    // does not wait for.
    timeseriesMigrations.$testReset();
    retentionMigration(ran);
    await locks.tryAcquire('migrate:memory/main', { leaseMs: 90_000 });
    await new TimeseriesMigrateHost().migrate();
    assert.equal(warn.mock.calls[0]?.[0], 'The history has steps the code does not');
    testMatch.like(warn.mock.calls[0][1], {
      area: 'timeseries',
      tech: 'memory',
      connection: 'main',
      versions: [2],
      latest: 1,
    });
    testMatch.same(
      (await timeseriesMigrate.check()).map((c) => [c.connection, c.unknown.map((r) => r.name)]),
      [['main', ['retention-2']]],
    );
    // A plain history, written by a task, is read the same way.
    vi.spyOn(tasks, 'isTask', 'get').mockReturnValue(true);
    timeseriesMigrations.define({
      connection: 'plain',
      version: 1,
      name: 'plain-1',
      up: () => Promise.resolve(),
    });
    await timeseriesMigrate.migrate(['--memory', 'plain']);
    vi.spyOn(tasks, 'isTask', 'get').mockReturnValue(false);
    testMatch.same(
      (await new TimeseriesMigrateTarget(plain).applied()).map((r) => r.name),
      ['plain-1'],
    );
    // Turned off, nothing is read.
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ DEPLOY_ENV: 'test', TIMESERIES_MIGRATE_SHOULD_CHECK: 'false' }, 'env'),
      ],
    });
    warn.mockClear();
    await new TimeseriesMigrateHost().migrate();
    assert.equal(warn.mock.calls.length, 0);
  });

  test('[timeseries-t162] TIMESERIES_MIGRATE_ON_START opens the connections with steps; one without steps, or a start without it and without the check, leaves them idle; a connection attached after the start is warned of once (record-39)', async () => {
    const ran: string[] = [];
    retentionMigration(ran);
    developerWarnings.$testReset();
    const warn = vi.spyOn(developerWarnings, 'warn');
    const lateWarnings = (): unknown[] =>
      warn.mock.calls
        .filter((c) => c[0] === 'leyyo.timeseries.migrate.late.source')
        .map((c) => c[2]);
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ DEPLOY_ENV: 'test', TIMESERIES_MIGRATE_ON_START: 'true' }, 'env'),
      ],
    });
    const main = ClientRecordMemory.create().configure({ eager: false }).attach();
    const other = ClientRecordMemory.create('other').configure({ eager: false }).attach();
    await new TimeseriesHost().connect();
    assert.equal(main.isConnected, false);
    const migrateHost = new TimeseriesMigrateHost();
    await migrateHost.migrate();
    assert.equal(main.isConnected, true);
    assert.ok((await main.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY))?.includes('"migration:1"'));
    assert.equal(other.isConnected, false);
    assert.equal(connections.find('timeseries', 'other')?.isIdle, true);
    testMatch.same(ran, ['1']);
    await migrateHost.finish();
    // record-39: one attached after the start got no migrations by itself; it is said, and
    // nothing is opened or run for it.
    assert.equal(lateWarnings().length, 0);
    const late = ClientRecordMemory.create('late').configure({ eager: false }).attach();
    testMatch.like(lateWarnings(), [
      { connection: 'late', driver: late.tech, skipped: ['migrations'] },
    ]);
    assert.equal(late.isConnected, false);
    testMatch.same(ran, ['1']);
    await main.close();
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    // Without it and without the check, which reads the history and so opens the connection,
    // they stay idle.
    config.load({
      sources: [
        testTool.source({ DEPLOY_ENV: 'test', TIMESERIES_MIGRATE_SHOULD_CHECK: 'false' }, 'env'),
      ],
    });
    const idle = ClientRecordMemory.create().configure({ eager: false }).attach();
    await new TimeseriesHost().connect();
    await migrateHost.migrate();
    await migrateHost.finish();
    assert.equal(idle.isConnected, false);
    testMatch.same(ran, ['1']);
    // Nothing runs at start, so nothing is skipped and nothing is said.
    ClientRecordMemory.create('quiet').configure({ eager: false }).attach();
    assert.equal(lateWarnings().length, 1);
    warn.mockRestore();
  });

  test('[timeseries-t226] the warning of a time series connection attached after the start is really logged by the core, under a key it takes, and the application runs on', async () => {
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ DEPLOY_ENV: 'test', TIMESERIES_MIGRATE_ON_START: 'true' }, 'env'),
      ],
    });
    ClientRecordMemory.create().configure({ eager: false }).attach();
    developerWarnings.$testReset();
    const records = logger.$testCapture();
    const lines = (): typeof records =>
      records.filter((r) => r.message === 'developer warning' || r.level === 'error');
    const lifecycle = testTool.lifecycle([TimeseriesMigrateHost, TimeseriesHost]);
    await lifecycle.start();
    try {
      ClientRecordMemory.create('late').configure({ eager: false }).attach();
      // No spy: the core checked the key and wrote the line (a key it refuses comes out as an error).
      testMatch.like(lines(), [
        {
          level: 'warn',
          message: 'developer warning',
          error: { code: 'leyyo.timeseries.migrate.late.source', params: { connection: 'late' } },
        },
      ]);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });

  /** Defines a migration and a seed that note `<connection> migrated` and `<connection> seeded`. */
  function lateSteps(connection: string, ran: string[], state = { isFailing: false }): void {
    timeseriesMigrations.define({
      connection,
      version: 1,
      name: 'first',
      up: () => {
        if (state.isFailing) {
          return Promise.reject(new TypeError(`${connection} cannot be migrated`));
        }
        ran.push(`${connection} migrated`);
        return Promise.resolve();
      },
    });
    timeseriesSeeds.define({
      connection,
      environments: ['test'],
      version: 1,
      name: 'first',
      run: () => {
        ran.push(`${connection} seeded`);
        return Promise.resolve();
      },
    });
  }

  /** The settings of a start that runs the migrations and the seeds. */
  function loadOnStart(): void {
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          {
            DEPLOY_ENV: 'test',
            TIMESERIES_MIGRATE_ON_START: 'true',
            TIMESERIES_SEED_ON_START: 'true',
          },
          'env',
        ),
      ],
    });
  }

  test('[timeseries-t228] a time series connection attached after the migrate host ran is migrated, then seeded, in the same start: in a bootstrap hook before the ready stage, in a ready hook at verify; a failing one stops the start, a task leaves all of it to its own run', async () => {
    const ran: string[] = [];
    const seen: string[][] = [];
    const state = { isFailing: false };
    @Injectable()
    class LateSetup {
      /** Attaches a connection after the migrations of the others ran. */
      @OnBootstrap({ after: [TimeseriesMigrateHost] })
      attach(): void {
        TimeseriesMemory.create('boot').configure({ eager: false }).attach();
      }

      /** Notes what the bootstrap stage ran, and attaches another one. */
      @OnReady()
      use(): void {
        seen.push([...ran]);
        TimeseriesMemory.create('ready').configure({ eager: false }).attach();
      }
    }
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('boot', ran, state);
    lateSteps('ready', ran);
    TimeseriesMemory.create().configure({ eager: false }).attach();
    developerWarnings.$testReset();
    const warn = vi.spyOn(developerWarnings, 'warn');
    const hosts = [TimeseriesSeedHost, LateSetup, TimeseriesMigrateHost, TimeseriesHost];
    const lifecycle = testTool.lifecycle(hosts);
    await lifecycle.start();
    try {
      const atReady = ['main migrated', 'boot migrated', 'main seeded', 'boot seeded'];
      testMatch.same(seen, [atReady]);
      testMatch.same(ran, [...atReady, 'ready migrated', 'ready seeded']);
      assert.equal(
        warn.mock.calls.filter((c) => c[0] === 'leyyo.timeseries.migrate.late.source').length,
        0,
      );
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      timeseries.$testReset();
    }
    // A late migration that fails stops the start before its seeds, as an early one does.
    ran.length = 0;
    state.isFailing = true;
    TimeseriesMemory.create().configure({ eager: false }).attach();
    const failing = testTool.lifecycle(hosts);
    try {
      const error = (await testTool.rejectionOf(failing.start())) as DeveloperError;
      testMatch.like(error.params, { target: 'TimeseriesSeedHost', member: 'seed' });
      assert.equal(failing.state, 'failed');
      testMatch.same(ran, ['main migrated']);
    } finally {
      connections.$testReset();
      timeseries.$testReset();
    }
    // A task: the start runs nothing; its own run takes everything attached by then.
    ran.length = 0;
    state.isFailing = false;
    TimeseriesMemory.create().configure({ eager: false }).attach();
    vi.spyOn(tasks, 'isTask', 'get').mockReturnValue(true);
    const host = new TimeseriesHost();
    await host.connect();
    await new TimeseriesMigrateHost().migrate();
    TimeseriesMemory.create('boot').configure({ eager: false }).attach();
    await new TimeseriesSeedHost().seed();
    testMatch.same(ran, []);
    await timeseriesMigrate.migrate();
    testMatch.same(ran, ['main migrated', 'boot migrated']);
    await host.close();
    vi.restoreAllMocks();
  });

  test('[timeseries-t229] a time series connection attached while the application runs gets no steps and is warned of; a start without a late one runs each step once and logs nothing more', async () => {
    const ran: string[] = [];
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('runtime', ran);
    TimeseriesMemory.create().configure({ eager: false }).attach();
    developerWarnings.$testReset();
    const records = logger.$testCapture();
    // The locks of the migrations warn that they are held in memory; no matter here.
    const problems = (): typeof records =>
      records.filter(
        (r) =>
          (r.level === 'warn' || r.level === 'error') &&
          !JSON.stringify(r).includes('leyyo.lock.memory'),
      );
    const lifecycle = testTool.lifecycle([
      TimeseriesSeedHost,
      TimeseriesMigrateHost,
      TimeseriesHost,
    ]);
    await lifecycle.start();
    try {
      testMatch.same(ran, ['main migrated', 'main seeded']);
      const steps = (): typeof records => records.filter((r) => r.message.startsWith('Step '));
      assert.equal(steps().length, 2);
      assert.equal(problems().length, 0);
      const runtime = TimeseriesMemory.create('runtime').configure({ eager: false }).attach();
      await testTool.flush();
      testMatch.same(ran, ['main migrated', 'main seeded']);
      assert.equal(runtime.isConnected, false);
      testMatch.like(problems(), [
        {
          message: 'developer warning',
          error: {
            code: 'leyyo.timeseries.migrate.late.source',
            params: { connection: 'runtime', skipped: ['migrations', 'seeds'] },
          },
        },
      ]);
      // The application asks for them, as the fix of the warning says.
      await timeseriesMigrate.migrate(['--memory', 'runtime']);
      testMatch.same(ran, ['main migrated', 'main seeded', 'runtime migrated']);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });

  test('[timeseries-t230] an optional time series connection that is down at start stops nothing: the others are migrated and seeded, its own steps run when it is back, migrations before seeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const ran: string[] = [];
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('reports', ran);
    FlakyMemory.down.add('reports');
    FlakyMemory.create('reports').configure({}).optional().attach();
    TimeseriesMemory.create().configure({}).attach();
    const lifecycle = testTool.lifecycle([
      TimeseriesSeedHost,
      TimeseriesMigrateHost,
      TimeseriesHost,
    ]);
    await lifecycle.start();
    try {
      testMatch.same(ran, ['main migrated', 'main seeded']);
      const reports = connections.find('timeseries', 'reports');
      assert.equal(reports?.isUp, false);
      FlakyMemory.down.clear();
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(reports.isUp, true);
      testMatch.same(ran.slice(2), ['reports migrated', 'reports seeded']);
      // Done once: a later return runs nothing again.
      reports.report(new TimeseriesUnavailableError({ connection: 'reports', op: 'test' }));
      reports.report();
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(ran.length, 4);
    } finally {
      FlakyMemory.down.clear();
      vi.useRealTimers();
      await lifecycle.stop();
      connections.$testReset();
    }
  });

  test('[timeseries-t231] a required time series connection that is down for its steps stops the start, also next to an optional one that is down', async () => {
    const ran: string[] = [];
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('reports', ran);
    ['main', 'reports'].forEach((name) => FlakyMemory.down.add(name));
    FlakyMemory.create('reports').configure({ eager: false }).optional().attach();
    FlakyMemory.create().configure({ eager: false }).attach();
    const lifecycle = testTool.lifecycle([
      TimeseriesSeedHost,
      TimeseriesMigrateHost,
      TimeseriesHost,
    ]);
    try {
      const error = (await testTool.rejectionOf(lifecycle.start())) as DeveloperError;
      testMatch.like(error.params, { target: 'TimeseriesMigrateHost', member: 'migrate' });
      const [cause] = error.$causes;
      assert.ok(cause instanceof TimeseriesUnavailableError);
      assert.equal(cause.params['connection'], 'main');
      assert.equal(lifecycle.state, 'failed');
      testMatch.same(ran, []);
    } finally {
      FlakyMemory.down.clear();
      connections.$testReset();
    }
  });
});
