import { config, developerWarnings, Injectable, OnBootstrap, OnVerify } from '@leyyo/core';
import { TimeseriesHost, timeseries } from '@leyyo/timeseries';
import { createStartRuns, migrateHooks } from '@leyyo/migrate';
import { timeseriesArea } from './area.ts';
import { TimeseriesMigrateConfig, TimeseriesSeedConfig } from './config/migrate.config.ts';

/** The longest timeout a Node.js timer takes: the hooks wait as long as the steps take. */
const MAX_TIMER_MS = 2_147_483_647;

/** The steps of the start, connection by connection; nothing runs in a task. */
const timeseriesStartRuns = createStartRuns({
  area: timeseriesArea,
  label: 'time series connection',
  watch: timeseries.$leyyo.watch,
  migrate: () => config.get(TimeseriesMigrateConfig),
  seed: () => config.get(TimeseriesSeedConfig),
  warn: (message, params) => {
    developerWarnings.warn('leyyo.timeseries.migrate.late.source', message, params);
  },
});

/**
 * Applies the migrations at bootstrap when `TIMESERIES_MIGRATE_ON_START` is on: after
 * `TimeseriesHost` registered the connections, before the ready stage. A connection with steps
 * opens here, on the first call of its run (also one that is not eager); one without steps stays as
 * it is. With it off, it checks them instead (`TIMESERIES_MIGRATE_SHOULD_CHECK`, on by default): a
 * step the history has and the code does not is a warning, so a pod of an older image says its
 * schema is ahead of it. A connection attached after it ran gets the same during the start: one
 * attached inside a later bootstrap hook before the seeds, at the end of bootstrap; one attached
 * inside a ready hook at `verify`, before the application counts as running. One attached while the
 * application runs gets none: the application calls `timeseriesMigrate.migrate(['--<tech>', name])`
 * itself, and a developer warning says so once per connection
 * (`leyyo.timeseries.migrate.late.source`). A run of `leyyo run` skips all of it; the task does its
 * own work. Joins the application when the package is imported.
 */
@Injectable()
export class TimeseriesMigrateHost {
  /**
   * Applies the pending migrations of every attached connection, when asked to; checks them against
   * the history otherwise.
   * @throws {BaseError} the error of a required connection that cannot open, or of a failing step,
   * which stops the start.
   */
  @OnBootstrap({ after: [TimeseriesHost], timeoutMs: MAX_TIMER_MS })
  async migrate(): Promise<void> {
    await timeseriesStartRuns.migrate();
  }

  /**
   * Applies the pending migrations, then the pending seeds, of the connections attached inside a
   * ready hook, after every ready hook, and ends the steps of the start; a failing one stops the
   * start, as at bootstrap.
   * @throws {BaseError} the errors of `migrate`.
   */
  @OnVerify({ after: [TimeseriesHost], timeoutMs: MAX_TIMER_MS })
  async finish(): Promise<void> {
    await timeseriesStartRuns.finish();
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `TIMESERIES_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before
 * the ready stage. A connection attached inside a bootstrap hook after `TimeseriesMigrateHost` ran
 * is migrated here first, whether the seeds are on or not. A run of `leyyo run` skips it. Joins the
 * application when the package is imported.
 */
@Injectable()
export class TimeseriesSeedHost {
  /**
   * Applies the pending migrations of the connections attached since `TimeseriesMigrateHost` ran,
   * then the pending seeds of every attached connection, when asked to; the connections with steps
   * open for it.
   * @throws {BaseError} the error of a required connection that cannot open, or of a failing step,
   * which stops the start.
   */
  @OnBootstrap(migrateHooks.seedHook(() => TimeseriesSeedHost, MAX_TIMER_MS))
  async seed(): Promise<void> {
    await timeseriesStartRuns.seed();
  }
}
