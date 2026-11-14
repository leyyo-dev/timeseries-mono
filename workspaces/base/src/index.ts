import './guard.ts';
import './literals.ts';

export {
  TIMESERIES_DEFAULT_NAME,
  TimeseriesBase,
  type TimeseriesBaseLeyyo,
  type TimeseriesOptions,
  type TimeseriesParams,
  type TimeseriesRoot,
  type TimeseriesSettings,
  type TimeseriesPoint,
  type TimeseriesResult,
  type TimeseriesStampedPoint,
  type TimeseriesValue,
} from './base.ts';
export {
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
  type TimeseriesErrorClass,
} from './errors.ts';
export { timeseriesDriverTool, type TimeseriesNumberPlace } from './driver-tool.ts';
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
export { timeseries, type TimeseriesBaseClass, type TimeseriesPool } from './pool.ts';
export { TimeseriesSetup, type TimeseriesFactory, type TimeseriesSetupLeyyo } from './setup.ts';
export type { TimeseriesHook } from './hooks.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
