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
 * as it is. A run of `leyyo run` skips it. Joins the application when the package is imported.
 */
@Injectable()
export class TimeseriesMigrateHost {
  /** Applies the pending migrations of every attached connection, when asked to. */
  @OnBootstrap({ after: [TimeseriesHost], timeoutMs: MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (!tasks.isTask && config.get(TimeseriesMigrateConfig).onStart) {
      await timeseriesMigrate.migrate();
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
