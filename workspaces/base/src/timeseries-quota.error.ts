import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** A rate limit or a quota of the database stopped the call; retrying later may help. */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} refused the call: a limit was reached ({{op}})',
})
export class TimeseriesQuotaError extends TooManyRequestsError {}
