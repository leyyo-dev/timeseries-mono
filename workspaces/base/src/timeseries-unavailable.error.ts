import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database could not be reached, the connection broke or it failed on its side; retrying
 * later may help. The only class that marks an optional connection down (503).
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} is unavailable ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesUnavailableError extends ServiceUnavailableError {}
