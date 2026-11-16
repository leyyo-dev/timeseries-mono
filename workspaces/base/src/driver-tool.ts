import { DeveloperError, networkErrors } from '@leyyo/core';

/** Where a value that must be a number was found, for `numberOf`'s developer error. */
export interface TimeseriesNumberPlace {
  /** The driver's part of the error key: `leyyo.timeseries.{driver}.not-a-number`. */
  readonly driver: string;
  /** The database's name in the message (`RedisTimeSeries`, `VictoriaMetrics`). */
  readonly system: string;
  /** The name of the connection, when there is one. */
  readonly database?: string | undefined;
  /** The measurement of the point. */
  readonly measurement: string;
  /** The field that holds the value. */
  readonly field: string;
}

/** What the drivers of the package share: reading the values and the errors of their libraries. */
export interface TimeseriesDriverTool {
  /** Whether a code is one of `networkErrors.codes` of `@leyyo/core` (`ECONNREFUSED`, `ETIMEDOUT`, ...). */
  isNetworkCode(code: unknown): boolean;

  /** The value when it is a text, else `''` (a tag of a grouped row). */
  stringOf(value: unknown): string;

  /** A name as a double-quoted SQL identifier, its quotes doubled. */
  quote(name: string): string;

  numberOf(value: unknown, place: TimeseriesNumberPlace): number;
}

class TimeseriesDriverToolImpl implements TimeseriesDriverTool {
  isNetworkCode(code: unknown): boolean {
    return typeof code === 'string' && networkErrors.codes.has(code);
  }

  stringOf(value: unknown): string {
    return typeof value === 'string' ? value : '';
  }

  quote(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
  }

  numberOf(value: unknown, place: TimeseriesNumberPlace): number {
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'bigint') {
      return Number(value);
    }
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    const { driver, system, database, measurement, field } = place;
    throw new DeveloperError(
      `leyyo.timeseries.${driver}.not-a-number`,
      `${system} stores only numbers; a string field cannot be written`,
      {
        ...(database === undefined ? {} : { database }),
        measurement,
        field,
        hint: `${system} keeps one number per time; it has no room for text.`,
        fix: `Write field ${field} as a number, a bigint or a boolean (stored as 1 or 0).\nKeep text as a tag instead ({ tags: { status } }), or store text values with a driver that has string fields (TimeseriesInflux, TimeseriesPostgres).`,
      },
    );
  }
}

/** What the drivers share: `timeseriesDriverTool.stringOf(row.tag)`, `.isNetworkCode(e.code)`. */
export const timeseriesDriverTool: TimeseriesDriverTool = new TimeseriesDriverToolImpl();
