import '@leyyo/app-infra';
import { health, metrics, MetricsService } from '@leyyo/app-infra';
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
  setup: (name) => FakeTimeseries.create(name).configure({}),
  bare: (name) => FakeTimeseries.create(name),
  host: () => new TimeseriesHost(),
  operate: (db) => db.query('SELECT 1'),
  unavailable: TimeseriesUnavailableError,
  failOpen: (db, isFailing) => {
    (db as FakeTimeseries).failOpen = isFailing
      ? fakeLibraryError('unavailable', 'refused')
      : undefined;
  },
  health,
  inject: (name) => InjectTimeseries(name),
  metrics: {
    service: () => new MetricsService(),
    attach: (service) => {
      timeseriesMetrics.attach(service);
    },
    render: (service) => service.render(),
  },
  reset: () => {
    connections.$testReset();
    health.$testReset();
    // The host attaches the metrics to infra's shared service, which keeps their names.
    metrics.registry.clear();
    timeseriesMetrics.$testReset();
  },
});
