import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from './namespace.ts';

/** Any other failure of the database or its library. */
@ErrorDef(FQN, {
  message: 'Time series database {{connection}} failed ({{op}})',
})
export class TimeseriesDatabaseError extends BaseError {}
