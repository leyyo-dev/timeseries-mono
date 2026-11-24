import { networkErrors } from '@leyyo/core';

/** What the drivers of the package share: reading the values and the errors of their libraries. */
export interface TimeseriesDriverTool {
  /** Whether a code is one of `networkErrors.codes` of `@leyyo/core` (`ECONNREFUSED`, `ETIMEDOUT`, ...). */
  isNetworkCode(code: unknown): boolean;

  /** The value when it is a text, else `''` (a tag of a grouped row). */
  stringOf(value: unknown): string;

  /** A name as a double-quoted SQL identifier, its quotes doubled. */
  quote(name: string): string;

  /**
   * The number a database that keeps only numbers stores for a field value: a number as it is, a
   * bigint as a number, a boolean as 1 or 0; `undefined` for a string, which the driver refuses with
   * its own developer error (`leyyo.timeseries.redis.not-a-number`, ...).
   */
  toNumber(value: unknown): number | undefined;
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

  toNumber(value: unknown): number | undefined {
    if (typeof value === 'number') {
      return value;
    }
    if (typeof value === 'bigint') {
      return Number(value);
    }
    if (typeof value === 'boolean') {
      return value ? 1 : 0;
    }
    return undefined;
  }
}

/** What the drivers share: `timeseriesDriverTool.stringOf(row.tag)`, `.isNetworkCode(e.code)`. */
export const timeseriesDriverTool: TimeseriesDriverTool = new TimeseriesDriverToolImpl();
