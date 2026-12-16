import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The query or the points are wrong: the syntax, an unknown table, column or database, a value of
 * another type than the one the column holds.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} refused the query or the points ({{op}})',
})
export class TimeseriesQueryError extends BaseError {}
