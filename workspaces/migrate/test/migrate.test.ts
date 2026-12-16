import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import { config, connections, tasks, type DeveloperError, type HookSet } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  TimeseriesHost,
  timeseries,
  type TimeseriesBase,
  type TimeseriesHook,
  type TimeseriesSettings,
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
  timeseriesMigrations,
  timeseriesPolicies,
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

describe('the migrations at start', () => {
  test('[timeseries-t162] TIMESERIES_MIGRATE_ON_START opens the connections with steps; one without steps, or a start without it, leaves them idle', async () => {
    const ran: string[] = [];
    retentionMigration(ran);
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
    await new TimeseriesMigrateHost().migrate();
    assert.equal(main.isConnected, true);
    assert.ok((await main.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY))?.includes('"migration:1"'));
    assert.equal(other.isConnected, false);
    assert.equal(connections.find('timeseries', 'other')?.isIdle, true);
    testMatch.same(ran, ['1']);
    await main.close();
    connections.$testReset();
    timeseries.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const idle = ClientRecordMemory.create().configure({ eager: false }).attach();
    await new TimeseriesHost().connect();
    await new TimeseriesMigrateHost().migrate();
    assert.equal(idle.isConnected, false);
    testMatch.same(ran, ['1']);
  });
});
