import './guard.ts';
import './literals.ts';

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
export type {
  TimeseriesRange,
  TimeseriesRangeRow,
  TimeseriesSeries,
  TimeseriesSeriesPoint,
} from './range.ts';
export type { TimeseriesAggregate } from './timeseries-aggregate.ts';
export { TimeseriesAggregateItems } from './timeseries-aggregate.ts';
export { InjectTimeseries } from './inject.ts';
export {
  timeseriesMetrics,
  type MetricFactory,
  type OperationResult,
  type TimeseriesMetrics,
} from './metrics.ts';
export { timeseries, type TimeseriesDatabaseClass, type TimeseriesPool } from './pool.ts';
export {
  TimeseriesSetup,
  type TimeseriesFactory,
  type TimeseriesOptions,
  type TimeseriesSetupOptions,
} from './setup.ts';
