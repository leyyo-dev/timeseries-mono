import { ErrorDef } from '@leyyo/core';
import { TimeseriesQueryError } from './timeseries-query.error.ts';
import { FQN } from './namespace.ts';

/**
 * A `range` or a `query` gave more rows than `maxRows` (100000 by default): reading stopped there
 * instead of growing the memory without end. Narrow the time range, aggregate (`range` with
 * `aggregate`, `GROUP BY` / `date_bin` in a query), page with `LIMIT` and `OFFSET` or a moving time
 * bound, or raise `maxRows`.
 */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} gave more than {{maxRows}} rows ({{op}})',
})
export class TimeseriesTooManyRowsError extends TimeseriesQueryError {}
