import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/** A rate limit or a quota of the database stopped the call; retrying later may help. */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} refused the call: a limit was reached ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesQuotaError extends TooManyRequestsError {}
