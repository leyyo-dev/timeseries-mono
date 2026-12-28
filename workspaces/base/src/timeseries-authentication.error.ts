import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} refused the credentials or a grant ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesAuthenticationError extends BaseError {}
