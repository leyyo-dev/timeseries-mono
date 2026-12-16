import { DeveloperError } from '@leyyo/core';
import { TimeseriesAggregateItems, type TimeseriesAggregate } from './timeseries-aggregate.ts';

/**
 * How long the points of a measurement stay, set by a step of `@leyyo/timeseries-migrate`
 * (`timeseriesPolicies.retain`): older points are dropped by the database itself.
 */
export interface TimeseriesRetention {
  /**
   * The measurement (the table, the collection, the series of a key); left out on a driver whose
   * retention holds for the whole database (InfluxDB), required on the others.
   */
  readonly measurement?: string;
  /** How long a point stays, in milliseconds; `0` keeps the points for ever (no retention). */
  readonly keepMs: number;
}

/**
 * The tags the points of a downsampled measurement keep: `all` keeps every series apart (each with
 * all its tags), a list keeps those tags and aggregates the points of a bucket that differ only in
 * the others together.
 */
export type TimeseriesDownsamplingTags = 'all' | readonly string[];

/**
 * A rule that keeps buckets of a measurement in another one, made by the database as points come
 * (a RedisTimeSeries compaction, a TimescaleDB continuous aggregate, a QuestDB materialized view),
 * set by a step of `@leyyo/timeseries-migrate` (`timeseriesPolicies.downsample`).
 */
export interface TimeseriesDownsampling {
  /** The measurement the points come from. */
  readonly measurement: string;
  /** The measurement of the buckets, another one; `range` reads it like any measurement. */
  readonly into: string;
  /** The fields aggregated; each keeps its name in `into`. */
  readonly fields: readonly string[];
  /** The function of a bucket. */
  readonly fn: TimeseriesAggregate;
  /** The width of a bucket in milliseconds, aligned to the epoch. */
  readonly everyMs: number;
  /** The tags the buckets keep (`TimeseriesDownsamplingTags`). */
  readonly tags: TimeseriesDownsamplingTags;
  /** How long the buckets stay, in milliseconds; for ever when missing or `0`. */
  readonly keepMs?: number;
}

/** A name of a tag: a label name, as `range` takes it. */
const TAG = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Checks the policies before a driver gets them. */
export interface PolicyCheck {
  /** @throws {DeveloperError} `leyyo.timeseries.invalid-policy`. */
  retention(connection: string, driver: string, retention: TimeseriesRetention): void;
  /** @throws {DeveloperError} `leyyo.timeseries.invalid-policy`. */
  downsampling(connection: string, driver: string, rule: TimeseriesDownsampling): void;
}

class PolicyCheckImpl implements PolicyCheck {
  retention(connection: string, driver: string, retention: TimeseriesRetention): void {
    const measurement = retention.measurement;
    if (measurement !== undefined && (typeof measurement !== 'string' || measurement === '')) {
      this._refuse(connection, driver, 'measurement', 'measurement is a name, never empty');
    }
    if (!this._isDuration(retention.keepMs, true)) {
      this._refuse(connection, driver, 'keepMs', 'keepMs is an integer of 0 or more');
    }
  }

  downsampling(connection: string, driver: string, rule: TimeseriesDownsampling): void {
    if (typeof rule.measurement !== 'string' || rule.measurement === '') {
      this._refuse(connection, driver, 'measurement', 'measurement is a name, never empty');
    }
    if (typeof rule.into !== 'string' || rule.into === '' || rule.into === rule.measurement) {
      this._refuse(connection, driver, 'into', 'into is a name other than measurement');
    }
    const fields = rule.fields as unknown;
    if (
      !Array.isArray(fields) ||
      fields.length === 0 ||
      fields.some((f) => typeof f !== 'string' || f === '') ||
      new Set(fields).size !== fields.length
    ) {
      this._refuse(connection, driver, 'fields', 'fields is a list of names, not empty, no twice');
    }
    if (!(TimeseriesAggregateItems as readonly string[]).includes(rule.fn)) {
      this._refuse(connection, driver, 'fn', `fn is one of ${TimeseriesAggregateItems.join(', ')}`);
    }
    if (!this._isDuration(rule.everyMs, false)) {
      this._refuse(connection, driver, 'everyMs', 'everyMs is a positive integer');
    }
    const tags = rule.tags as unknown;
    if (
      tags !== 'all' &&
      (!Array.isArray(tags) ||
        tags.some((t) => typeof t !== 'string' || !TAG.test(t)) ||
        new Set(tags).size !== tags.length)
    ) {
      this._refuse(connection, driver, 'tags', "tags is 'all' or a list of tag names");
    }
    if (rule.keepMs !== undefined && !this._isDuration(rule.keepMs, true)) {
      this._refuse(connection, driver, 'keepMs', 'keepMs is an integer of 0 or more');
    }
  }

  /** Whether a value is a whole number of milliseconds (`0` allowed when `zero`). */
  private _isDuration(value: unknown, zero: boolean): boolean {
    return (
      typeof value === 'number' && Number.isSafeInteger(value) && (zero ? value >= 0 : value > 0)
    );
  }

  /** @throws {DeveloperError} `leyyo.timeseries.invalid-policy`. */
  private _refuse(connection: string, driver: string, option: string, message: string): never {
    throw new DeveloperError('leyyo.timeseries.invalid-policy', message, {
      connection,
      driver,
      option,
      hint: 'A retention or a downsampling rule is applied by the database as it is; a wrong value would drop points or aggregate them wrongly.',
      fix: `Fix ${option} of the policy: timeseriesPolicies.retain(db, { measurement: 'cpu', keepMs: 30 * 86_400_000 }), timeseriesPolicies.downsample(db, { measurement: 'cpu', into: 'cpu_1h', fields: ['usage'], fn: 'avg', everyMs: 3_600_000, tags: ['host'] }).`,
    });
  }
}

/** Checks the policies before a driver gets them (`TimeseriesBase`). */
export const policyCheck: PolicyCheck = new PolicyCheckImpl();
