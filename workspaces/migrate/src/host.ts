import { config, Injectable, OnBootstrap, tasks } from '@leyyo/core';
import { TimeseriesHost } from '@leyyo/timeseries';
import { migrateHooks } from '@leyyo/migrate';
import { timeseriesMigrate } from './area.ts';
import { TimeseriesMigrateConfig, TimeseriesSeedConfig } from './config.ts';

/** The longest timeout a Node.js timer takes: the hooks wait as long as the steps take. */
const MAX_TIMER_MS = 2_147_483_647;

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
   * against the history otherwise.
   */
  @OnBootstrap({ after: [TimeseriesHost], timeoutMs: MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (tasks.isTask) {
      return;
    }
    const options = config.get(TimeseriesMigrateConfig);
    if (options.onStart) {
      await timeseriesMigrate.migrate();
    } else if (options.shouldCheck) {
      await timeseriesMigrate.check();
    }
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `TIMESERIES_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before the
 * ready stage. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class TimeseriesSeedHost {
  /** Applies the pending seeds of every attached connection, when asked to. */
  @OnBootstrap(migrateHooks.seedHook(() => TimeseriesSeedHost, MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask && config.get(TimeseriesSeedConfig).onStart) {
      await timeseriesMigrate.seed();
    }
  }
}
