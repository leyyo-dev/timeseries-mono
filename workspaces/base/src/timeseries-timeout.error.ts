import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * One call ran out of time: a query or a statement timed out, a lock wait timed out. Retrying
 * later may help (504); the connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} did not finish the call in time ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesTimeoutError extends GatewayTimeoutError {}
