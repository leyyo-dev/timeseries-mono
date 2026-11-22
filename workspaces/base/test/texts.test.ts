import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesTooManyRowsError,
  TimeseriesUnavailableError,
  TimeseriesAggregateItems,
} from '@leyyo/timeseries';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class and every value of every exported literal has an en text (the leyyo
// `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[timeseries-t77] every error class has a text', () => {
    const errors = texts['leyyo.timeseries.error'] ?? {};
    const classes = [
      TimeseriesAuthenticationError,
      TimeseriesDatabaseError,
      TimeseriesQueryError,
      TimeseriesQuotaError,
      TimeseriesTimeoutError,
      TimeseriesTooManyRowsError,
      TimeseriesUnavailableError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });

  test('[timeseries-t78] every value of TimeseriesAggregate has a text', () => {
    const values = texts['leyyo.timeseries.TimeseriesAggregate'] ?? {};
    testMatch.same(Object.keys(values).sort(), [...TimeseriesAggregateItems].sort());
  });
});
