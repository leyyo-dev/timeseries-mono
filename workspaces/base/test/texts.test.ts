import { describe, expect, it } from 'vitest';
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

describe('[2.1] en texts', () => {
  it('[2.1.1] every error class has a text', () => {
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
      expect(errors[cls.name], cls.name).toBeTypeOf('string');
    }
    expect(Object.keys(errors).sort()).toEqual(classes.map((c) => c.name).sort());
  });

  it('[2.1.2] every value of TimeseriesAggregate has a text', () => {
    const values = texts['leyyo.timeseries.TimeseriesAggregate'] ?? {};
    expect(Object.keys(values).sort()).toEqual([...TimeseriesAggregateItems].sort());
  });
});
