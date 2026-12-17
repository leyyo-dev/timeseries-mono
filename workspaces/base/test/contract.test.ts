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
  // The contract opens every connection at bootstrap: eager; `lazy` tests the open on the first
  // call (dsr.3.8), timeseries-t160 and timeseries-t161 what is the area's own.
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
  lazy: {
    setup: (name) => FakeTimeseries.create(name).configure({}),
    native: (db) => db.native,
    hold: (db) => {
      let release = (): void => undefined;
      (db as FakeTimeseries).openGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
      };
    },
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    timeseriesMetrics.$testReset();
  },
});
