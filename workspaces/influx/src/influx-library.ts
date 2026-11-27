import { DeveloperError } from '@leyyo/core';
import type * as InfluxModule from '@influxdata/influxdb3-client';

/** The InfluxDB 3 client library. */
type InfluxLibraryModule = typeof InfluxModule;

/**
 * The InfluxDB 3 client, loaded on its first use (when a connection opens): an application whose
 * connection never opens never loads it.
 */
export interface InfluxLibrary {
  /** Loads the library once; concurrent calls share one load. */
  load(): Promise<InfluxLibraryModule>;
  /**
   * The loaded library, for the code that runs on an open connection.
   * @throws {DeveloperError} `leyyo.timeseries.not-open` before a connection opened.
   */
  readonly module: InfluxLibraryModule;
  /**
   * The library once it is loaded; `undefined` before, when no error can be one of its classes.
   */
  readonly loaded: InfluxLibraryModule | undefined;
}

class InfluxLibraryImpl implements InfluxLibrary {
  private _loading: Promise<InfluxLibraryModule> | undefined;
  private _module: InfluxLibraryModule | undefined;

  load(): Promise<InfluxLibraryModule> {
    this._loading ??= import('@influxdata/influxdb3-client').then((m) => {
      this._module = m;
      return m;
    });
    return this._loading;
  }

  get module(): InfluxLibraryModule {
    if (this._module === undefined) {
      throw new DeveloperError(
        'leyyo.timeseries.not-open',
        'The InfluxDB 3 client is loaded when a connection opens',
        {
          hint: 'TimeseriesInflux loads @influxdata/influxdb3-client when its connection opens (on its first call, or at bootstrap for an eager one); nothing runs on the library before that.',
          fix: 'Await connect() of the connection, or make a call on it, before the code that needs the library.',
        },
      );
    }
    return this._module;
  }

  get loaded(): InfluxLibraryModule | undefined {
    return this._module;
  }
}

/** The InfluxDB 3 client, loaded on its first use. */
export const influxLibrary: InfluxLibrary = new InfluxLibraryImpl();
