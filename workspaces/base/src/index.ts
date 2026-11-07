import './guard.ts';

export {
  TimeseriesDatabase,
  type TimeseriesParams,
  type TimeseriesPoint,
  type TimeseriesResult,
  type TimeseriesStampedPoint,
  type TimeseriesValue,
} from './database.ts';
export {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
} from './errors.ts';
export { TimeseriesHost } from './host.ts';
export { InjectTimeseries } from './inject.ts';
export { timeseries, type TimeseriesDatabaseClass, type TimeseriesPool } from './pool.ts';
export {
  TimeseriesSetup,
  type TimeseriesFactory,
  type TimeseriesOptions,
  type TimeseriesSetupOptions,
} from './setup.ts';
