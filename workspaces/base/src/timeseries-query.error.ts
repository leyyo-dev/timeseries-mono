import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The query or the points are wrong: the syntax, an unknown table, column or database, a value of
 * another type than the one the column holds.
 */
@ErrorDef({
  message: 'Time series database {{database}} refused the query or the points ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesQueryError',
})
export class TimeseriesQueryError extends BaseError {}
