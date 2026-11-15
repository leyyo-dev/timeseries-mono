import { BaseError, ErrorDef } from '@leyyo/core';

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'Time series database {{database}} failed ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesDatabaseError',
})
export class TimeseriesDatabaseError extends BaseError {}
