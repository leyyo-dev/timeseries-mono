import { ErrorDef, TooManyRequestsError } from '@leyyo/core';

/** A rate limit or a quota of the database stopped the call; retrying later may help. */
@ErrorDef({
  message: 'Time series database {{database}} refused the call: a limit was reached ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesQuotaError',
})
export class TimeseriesQuotaError extends TooManyRequestsError {}
