import { config, developerWarnings, Injectable, logger, OnBootstrap, tasks } from '@leyyo/core';
import { TimeseriesHost, timeseries, type TimeseriesBase } from '@leyyo/timeseries';
import { migrateHooks } from '@leyyo/migrate';
import { timeseriesMigrate } from './area.ts';
import { TimeseriesMigrateConfig, TimeseriesSeedConfig } from './config.ts';

/** The longest timeout a Node.js timer takes: the hooks wait as long as the steps take. */
const MAX_TIMER_MS = 2_147_483_647;

const log = logger.named('leyyo.timeseries-migrate.TimeseriesLateSources');

/**
 * Says which connections missed a pass of the start: the migrations and the seeds run once each, at
 * bootstrap, over the connections attached by then, and one attached after a pass (inside a later
 * hook, or while the application runs) gets none of it. Nothing runs for it here; it is warned of,
 * once per connection (`leyyo.timeseries.migrate.late.source`, record-39).
 */
class TimeseriesLateSources {
  /** Whether the migrate pass of this start ran. */
  private _isMigrated = false;
  /** Whether the seed pass of this start ran. */
  private _isSeeded = false;

  /**
   * A start begins: no pass ran yet, and the pool tells of every connection attached from now on
   * (`observe` of its watch, after `TimeseriesHost` took it). `TimeseriesHost` ends it as it stops.
   */
  begin(): void {
    this._isMigrated = false;
    this._isSeeded = false;
    timeseries.$leyyo.watch.observe(this._warn, (e) => {
      log.error('The warning of a time series connection attached after the start failed', e);
    });
  }

  /** The migrate pass ran: a connection attached from now on gets no migrations by itself. */
  migrated(): void {
    this._isMigrated = true;
  }

  /** The seed pass ran: a connection attached from now on gets no seeds by itself. */
  seeded(): void {
    this._isSeeded = true;
  }

  /**
   * Says once per connection which steps of the start one attached after their pass did not get;
   * nothing is run and nothing is opened for it. A field, so the same function observes once
   * however often the host starts.
   */
  private readonly _warn = (connection: TimeseriesBase): void => {
    const skipped = [
      ...(this._isMigrated && config.get(TimeseriesMigrateConfig).onStart ? ['migrations'] : []),
      ...(this._isSeeded && config.get(TimeseriesSeedConfig).onStart ? ['seeds'] : []),
    ];
    if (skipped.length === 0) {
      // Its pass is still to come, or nothing runs at start (the check alone is not worth it).
      return;
    }
    developerWarnings.warn(
      'leyyo.timeseries.migrate.late.source',
      `The time series connection ${connection.name} (${connection.tech}) was attached after the start ran its ${skipped.join(' and ')}: they did not run for it`,
      {
        connection: connection.name,
        driver: connection.tech,
        skipped,
        hint: 'The steps of the start (TIMESERIES_MIGRATE_ON_START, TIMESERIES_SEED_ON_START) run once, at bootstrap, for the connections attached by then; one attached after a pass gets none of it, and nothing counted its pending steps: that needs its history, so an open connection.',
        fix: `Call await timeseriesMigrate.migrate(['--${connection.tech}', '${connection.name}']) (and timeseriesMigrate.seed with the same arguments) after the attach, or attach it before the start runs the steps (@OnBootstrap({ before: [TimeseriesHost] })).`,
      },
    );
  };
}

const timeseriesLateSources = new TimeseriesLateSources();

/**
 * Applies the migrations at bootstrap when `TIMESERIES_MIGRATE_ON_START` is on: after `TimeseriesHost`
 * registered the connections, before the ready stage. A connection with steps opens here, on the
 * first call of its run (a connection opens on its first call otherwise); one without steps stays
 * as it is. With it off, it checks them
 * instead (`TIMESERIES_MIGRATE_SHOULD_CHECK`, on by default): a step the history has and the code
 * does not is a warning, so a pod of an older image says its schema is ahead of it. A run of
 * `leyyo run` skips both. Joins the application when the package is imported.
 */
@Injectable()
export class TimeseriesMigrateHost {
  /**
   * Applies the pending migrations of every attached connection, when asked to; checks them
   * against the history otherwise. One pass: a connection attached after it gets no migrations in
   * this start, and a developer warning says so (`leyyo.timeseries.migrate.late.source`).
   */
  @OnBootstrap({ after: [TimeseriesHost], timeoutMs: MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (tasks.isTask) {
      return;
    }
    timeseriesLateSources.begin();
    const options = config.get(TimeseriesMigrateConfig);
    if (options.onStart) {
      await timeseriesMigrate.migrate();
    } else if (options.shouldCheck) {
      await timeseriesMigrate.check();
    }
    timeseriesLateSources.migrated();
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `TIMESERIES_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before the
 * ready stage. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class TimeseriesSeedHost {
  /**
   * Applies the pending seeds of every attached connection, when asked to. One pass: a connection
   * attached after it gets no seeds, and the same developer warning says so.
   */
  @OnBootstrap(migrateHooks.seedHook(() => TimeseriesSeedHost, MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (tasks.isTask) {
      return;
    }
    if (config.get(TimeseriesSeedConfig).onStart) {
      await timeseriesMigrate.seed();
    }
    timeseriesLateSources.seeded();
  }
}
