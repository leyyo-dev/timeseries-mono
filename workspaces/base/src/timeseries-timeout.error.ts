import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * One call ran out of time: a query or a statement timed out, a lock wait timed out. Retrying
 * later may help (504); the connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} did not finish the call in time ({{op}})',
})
export class TimeseriesTimeoutError extends GatewayTimeoutError {}
