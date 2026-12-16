import type {
  TimeseriesBase,
  TimeseriesDownsampling,
  TimeseriesRetention,
} from '@leyyo/timeseries';

/**
 * The retention and downsampling rules of a time series database, set by the steps of a
 * migration (versioned and reviewed with the rest of the database, decided 2026-12-16), never by
 * the options of a connection:
 *
 * ```ts
 * timeseriesMigrations.define({
 *   connection: 'main',
 *   version: 3,
 *   name: 'cpu-retention',
 *   up: (db) => timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs: 30 * 86_400_000 }),
 * });
 * ```
 *
 * Each driver sets them in its database's own way; one that cannot fails with a developer error,
 * never silently (see the README).
 */
export interface TimeseriesPolicies {
  /**
   * Sets how long the points of a measurement stay (of the whole database on InfluxDB, which
   * takes no measurement); `keepMs: 0` keeps them for ever. Runs again safely: it replaces the
   * retention.
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-retention`
   * (VictoriaMetrics, PostgreSQL without TimescaleDB), `leyyo.timeseries.retention-scope` (a
   * measurement on InfluxDB, none on the others).
   * @throws {BaseError} the error classes of `@leyyo/timeseries` for a failure of the database.
   */
  retain(database: TimeseriesBase, retention: TimeseriesRetention): Promise<void>;
  /**
   * Keeps buckets of a measurement in another one (`into`), made by the database as points come.
   * Runs again safely: an existing `into` stays as it is (a changed rule is a new `into`).
   * @throws {DeveloperError} `leyyo.timeseries.invalid-policy`, `leyyo.timeseries.no-downsampling`
   * (InfluxDB, MongoDB, VictoriaMetrics, PostgreSQL without TimescaleDB),
   * `leyyo.timeseries.downsampling-tags` (a list on Redis, `all` on TimescaleDB and QuestDB).
   * @throws {BaseError} the error classes of `@leyyo/timeseries` for a failure of the database.
   */
  downsample(database: TimeseriesBase, rule: TimeseriesDownsampling): Promise<void>;
}

class TimeseriesPoliciesImpl implements TimeseriesPolicies {
  retain(database: TimeseriesBase, retention: TimeseriesRetention): Promise<void> {
    return database.$leyyo.retain(retention);
  }

  downsample(database: TimeseriesBase, rule: TimeseriesDownsampling): Promise<void> {
    return database.$leyyo.downsample(rule);
  }
}

/** Sets retention and downsampling rules in the steps of a migration. */
export const timeseriesPolicies: TimeseriesPolicies = new TimeseriesPoliciesImpl();
