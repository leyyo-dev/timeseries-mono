import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `TimeseriesMigrateConfig`. */
export const TIMESERIES_MIGRATE_CONFIG = FQN.of('TimeseriesMigrateConfig');

/** The FQN of `TimeseriesSeedConfig`. */
export const TIMESERIES_SEED_CONFIG = FQN.of('TimeseriesSeedConfig');

/** Whether the migrations of the time series databases run at start, `TIMESERIES_MIGRATE_*`. */
@Config(TIMESERIES_MIGRATE_CONFIG, { prefix: 'TIMESERIES_MIGRATE' })
export class TimeseriesMigrateConfig {
  /**
   * `TIMESERIES_MIGRATE_ON_START` (`leyyo start --migrate`): applies the pending migrations of every
   * attached time series database at bootstrap, before anything serves; a database with steps opens
   * for it (on the first record of its run), also one that would open on its first call.
   */
  @Field('boolean')
  onStart = false;

  /**
   * `TIMESERIES_MIGRATE_SHOULD_CHECK`: with `onStart` off, reads the history of every attached
   * database that has migrations at bootstrap, without the lock, and warns of a step the history has
   * and the code does not (a pod of an older image on a newer schema). It opens such a database at
   * start; turn it off where a database must stay closed until its first call.
   */
  @Field('boolean')
  shouldCheck = true;
}

/** Whether the seeds of the time series databases run at start, `TIMESERIES_SEED_*`. */
@Config(TIMESERIES_SEED_CONFIG, { prefix: 'TIMESERIES_SEED' })
export class TimeseriesSeedConfig {
  /**
   * `TIMESERIES_SEED_ON_START` (`leyyo start --seed`): applies the pending seeds of `DEPLOY_ENV` on
   * every attached time series database at the end of bootstrap, after the migrations, before anything
   * serves.
   */
  @Field('boolean')
  onStart = false;
}
