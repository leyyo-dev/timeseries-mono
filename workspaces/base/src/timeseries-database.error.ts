import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/** Any other failure of the database or its library. */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} failed ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesDatabaseError extends BaseError {}
