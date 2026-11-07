import { BaseError, ErrorDef, ServiceUnavailableError, TooManyRequestsError } from '@leyyo/core';

/**
 * The database could not be reached, the connection broke or the call timed out; retrying later
 * may help.
 */
@ErrorDef({
  message: 'Time series database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesUnavailableError',
})
export class TimeseriesUnavailableError extends ServiceUnavailableError {}

/** The database refused the credentials, or they have no right to what was asked. */
@ErrorDef({
  message: 'Time series database {{database}} refused the credentials ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesAuthenticationError',
})
export class TimeseriesAuthenticationError extends ServiceUnavailableError {}

/** A rate limit or a quota of the database stopped the call; retrying later may help. */
@ErrorDef({
  message: 'Time series database {{database}} refused the call: a limit was reached ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesQuotaError',
})
export class TimeseriesQuotaError extends TooManyRequestsError {}

/**
 * The query or the points are wrong: the syntax, an unknown table, column or database, a value of
 * another type than the one the column holds.
 */
@ErrorDef({
  message: 'Time series database {{database}} refused the query or the points ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesQueryError',
})
export class TimeseriesQueryError extends BaseError {}

/** Any other failure of the database or its library. */
@ErrorDef({
  message: 'Time series database {{database}} failed ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesDatabaseError',
})
export class TimeseriesDatabaseError extends BaseError {}

/** One of the error classes of the package; a driver maps the errors of its library to them. */
export type TimeseriesErrorClass =
  | typeof TimeseriesUnavailableError
  | typeof TimeseriesAuthenticationError
  | typeof TimeseriesQuotaError
  | typeof TimeseriesQueryError
  | typeof TimeseriesDatabaseError;
