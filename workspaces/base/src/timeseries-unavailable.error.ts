import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';

/**
 * The database could not be reached, the connection broke or it failed on its side; retrying
 * later may help. The only class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'Time series database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesUnavailableError',
})
export class TimeseriesUnavailableError extends ServiceUnavailableError {}
