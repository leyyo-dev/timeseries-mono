import {
  BaseError,
  ErrorDef,
  GatewayTimeoutError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '@leyyo/core';

/**
 * The database could not be reached, the connection broke or it failed on its side; retrying
 * later may help. The only class that marks an optional connection down (503).
 */
@ErrorDef({
  message: 'Time series database {{database}} is unavailable ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesUnavailableError',
})
export class TimeseriesUnavailableError extends ServiceUnavailableError {}

/**
 * The database refused the credentials, or they have no right to what was asked: a problem of the
 * setup (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Time series database {{database}} refused the credentials or a grant ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesAuthenticationError',
})
export class TimeseriesAuthenticationError extends BaseError {}

/**
 * One call ran out of time: a query or a statement timed out, a lock wait timed out. Retrying
 * later may help (504); the connection stays up.
 */
@ErrorDef({
  message: 'Time series database {{database}} did not finish the call in time ({{op}})',
  fqn: 'leyyo.timeseries.TimeseriesTimeoutError',
})
export class TimeseriesTimeoutError extends GatewayTimeoutError {}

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
  | typeof TimeseriesTimeoutError
  | typeof TimeseriesQuotaError
  | typeof TimeseriesQueryError
  | typeof TimeseriesDatabaseError;
