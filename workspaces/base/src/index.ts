import './leyyo/guard.ts';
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
export { TIMESERIES_CONFIG, TimeseriesConfig } from './config/timeseries.config.ts';
export { TimeseriesAuthenticationError } from './timeseries-authentication.error.ts';
export { TimeseriesDatabaseError } from './timeseries-database.error.ts';
export { TimeseriesQueryError } from './timeseries-query.error.ts';
export { TimeseriesQuotaError } from './timeseries-quota.error.ts';
export { TimeseriesTimeoutError } from './timeseries-timeout.error.ts';
export { TimeseriesTooManyRowsError } from './timeseries-too-many-rows.error.ts';
export { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
export type { TimeseriesErrorClass } from './base.ts';
export { timeseriesDriverTool, type TimeseriesDriverTool } from './driver-tool.ts';
export { TimeseriesHost } from './host.ts';
export type {
  TimeseriesFieldRange,
  TimeseriesRange,
  TimeseriesRangeRow,
  TimeseriesSeries,
  TimeseriesSeriesPoint,
} from './range.ts';
export type { TimeseriesAggregate } from './timeseries-aggregate.ts';
export type {
  TimeseriesDownsampling,
  TimeseriesDownsamplingTags,
  TimeseriesRetention,
} from './policy.ts';
export { TimeseriesAggregateItems } from './timeseries-aggregate.ts';
export {
  TimeseriesConnectionScopeItems,
  type TimeseriesConnectionScope,
} from './timeseries-connection-scope.ts';
export { InjectTimeseries } from './inject.ts';
export { timeseriesMetrics, type OperationResult, type TimeseriesMetrics } from './metrics.ts';

export { timeseries, type TimeseriesBaseClass, type TimeseriesPool } from './pool.ts';
export { TimeseriesSetup, type TimeseriesFactory, type TimeseriesSetupLeyyo } from './setup.ts';
export type { TimeseriesHook } from './hooks.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
