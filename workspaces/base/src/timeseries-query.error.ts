import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { TIMESERIES_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The query or the points are wrong: the syntax, an unknown table, column or database, a value of
 * another type than the one the column holds.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} refused the query or the points ({{op}})',
  internalParams: TIMESERIES_INTERNAL_PARAMS,
})
export class TimeseriesQueryError extends BaseError {}
