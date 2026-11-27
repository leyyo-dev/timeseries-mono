import { connections } from '@leyyo/core';
import {
  InjectTimeseries,
  TimeseriesHost,
  TimeseriesUnavailableError,
  timeseries,
  timeseriesMetrics,
} from '@leyyo/timeseries';
import { dataSourceContractSuite } from '@leyyo/test/vitest';
import { fakeLibraryError, FakeTimeseries } from './fake.ts';

// The contract of the area (the leyyo `dsr` rule), through the fake driver.
dataSourceContractSuite(10, {
  area: 'timeseries',
  tech: 'fake',
  pool: timeseries,
  // The contract opens every connection at bootstrap: eager, as before connections opened on their
  // first call (broker-308); the lazy open is covered by timeseries-t160 and the tests after it.
  setup: (name) => FakeTimeseries.create(name).configure({ eager: true }),
  bare: (name) => FakeTimeseries.create(name),
  host: () => new TimeseriesHost(),
  operate: (db) => db.query('SELECT 1'),
  unavailable: TimeseriesUnavailableError,
  failOpen: (db, isFailing) => {
    (db as FakeTimeseries).failOpen = isFailing
      ? fakeLibraryError('unavailable', 'refused')
      : undefined;
  },
  drop: (db, isDropped) => {
    (db as FakeTimeseries).isDropped = isDropped;
  },
  inject: (name) => InjectTimeseries(name),
  infra: true,
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    timeseriesMetrics.$testReset();
  },
});
