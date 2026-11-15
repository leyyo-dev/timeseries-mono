import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/**
 * One call ran out of time: a query or a statement timed out, a lock wait timed out. Retrying
 * later may help (504); the connection stays up.
 */
@ErrorDef({
  message: 'Time series database {{database}} did not finish the call in time ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesTimeoutError',
})
export class TimeseriesTimeoutError extends GatewayTimeoutError {}
