import {
  createStepBooks,
  migrateRunner,
  type MigrateArea,
  type MigrateCheck,
  type MigrateReport,
} from '@leyyo/migrate';
import { timeseries, type TimeseriesBase } from '@leyyo/timeseries';
import { TimeseriesMigrateTarget } from './migrate-target.ts';

const books = createStepBooks<TimeseriesBase>('timeseries');

/**
 * The migrations of the time series databases, written in code:
 * `timeseriesMigrations.define({ connection, version, name, up })`: buckets, tables, retention and
 * downsampling rules.
 */
export const timeseriesMigrations = books.migrations;

/**
 * The seeds of the time series databases, written in code:
 * `timeseriesSeeds.define({ connection, environments, version, name, run })`.
 */
export const timeseriesSeeds = books.seeds;

/**
 * The search area of `@leyyo/migrate`: the attached databases of `@leyyo/search` and their steps in
 * code (an database has no files of statements), under the lock of `migrateLock` per database, or
 * from one task on an database without records.
 */
export const timeseriesArea: MigrateArea<TimeseriesBase, TimeseriesBase> = {
  area: 'timeseries',
  migrations: timeseriesMigrations,
  seeds: timeseriesSeeds,
  /** The attached time series databases. */
  connections: () => timeseries.list(),
  /** The target of an database: its lock, its history and how a step runs. */
  target: (database) => new TimeseriesMigrateTarget(database),
};

/** Runs the migrations and the seeds of the attached time series databases. */
export interface TimeseriesMigrate {
  /**
   * Applies the pending migrations: of the databases `args` names (`--<tech> [name]`, repeated; the
   * name `main` when it is left out), or of every attached database that has migrations.
   * @throws {DeveloperError} the developer errors of `migrateRunner.run` of `@leyyo/migrate`,
   * `leyyo.timeseries.migrate.task-only` on an database without records outside a task.
   * @throws {MigrateLockTimeoutError} when another process held an database's lock too long.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  migrate(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Applies the pending seeds of `DEPLOY_ENV`, selected as `migrate` selects.
   * @throws {DeveloperError} the developer errors of `migrate`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  seed(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Checks the migrations of every attached database that has some against its history, without
   * the lock: a step the history has and the code does not is logged as a warning (`The history
   * has steps the code does not`). `TimeseriesMigrateHost` runs it at bootstrap where the migrations
   * do not run. A history that cannot be read is logged at `debug` and skipped.
   * @throws {DeveloperError} the developer errors of the steps (`leyyo.migrate.duplicate-version`).
   */
  check(): Promise<readonly MigrateCheck[]>;
}

class TimeseriesMigrateImpl implements TimeseriesMigrate {
  migrate(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(timeseriesArea, 'migration', args);
  }

  seed(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(timeseriesArea, 'seed', args);
  }

  check(): Promise<readonly MigrateCheck[]> {
    return migrateRunner.check(timeseriesArea, 'migration');
  }
}

/** The migrations and the seeds of the attached time series databases. */
export const timeseriesMigrate: TimeseriesMigrate = new TimeseriesMigrateImpl();

// `leyyo run timeseries.migrate` and `leyyo run timeseries.seed` (`leyyo migrate timeseries`).
migrateRunner.defineTasks(timeseriesArea);
