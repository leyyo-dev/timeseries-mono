// samet-define:literal
const ITEMS = ['avg', 'min', 'max', 'sum', 'count', 'first', 'last'] as const;
/**
 * A function over the values of a time bucket: the average, the least, the most, the sum, how
 * many, the earliest or the latest.
 */
export type TimeseriesAggregate = (typeof ITEMS)[number];
/** Every value of `TimeseriesAggregate`. */
export const TimeseriesAggregateItems: readonly [TimeseriesAggregate, ...TimeseriesAggregate[]] =
  ITEMS;
