import {
  dataSourcePools,
  DeveloperError,
  stereotypes,
  type DataSourceClass,
  type DataSourcePool,
} from '@leyyo/core';
import type { TimeseriesBase } from './base.ts';
import { timeseriesHooks, type TimeseriesHook } from './hooks.ts';

declare module '@leyyo/core' {
  interface StereotypeMap {
    timeseries: true;
  }
}

// The registry is global and tests load the package again, so it is defined once.
if (!stereotypes.has('timeseries')) {
  stereotypes.define('timeseries', {
    description: 'A connection to a time series database; the driver is its sub-kind',
  });
}

/**
 * A class of time series connections, abstract ones included. Only its prototype and name are
 * needed, so classes with a protected constructor (every driver) fit too.
 */
export type TimeseriesBaseClass<D extends TimeseriesBase> = DataSourceClass<D>;

/**
 * The time series connections of the process, by name: the pool of `@leyyo/core`.
 * A read attaches the setups left without `.attach()` first.
 */
export type TimeseriesPool = DataSourcePool<TimeseriesBase, TimeseriesHook>;

/** The time series connections of the process: `timeseries.get('metrics')`. */
export const timeseries: TimeseriesPool = dataSourcePools.create<TimeseriesBase, TimeseriesHook>({
  hooks: timeseriesHooks,
  resetKey: 'leyyo.timeseries.timeseries',
  onAdd: (database) => {
    stereotypes.$leyyo.mark(database, 'timeseries', { sub: database.tech });
  },
  errors: {
    notFound: (name, known) =>
      new DeveloperError('leyyo.timeseries.not-found', 'No time series connection of this name', {
        name,
        hint: 'The pool holds only attached connections, by name (main without one); setups left without .attach() are attached at bootstrap.',
        fix: `Create the setup under this name, e.g. TimeseriesInflux.named('${name}').configure(TIMESERIES_INFLUX_CONFIG), or ask for an attached name (${known.join(', ') || 'none yet'}); read it after bootstrap.`,
      }),
    wrongClass: (name, expected, found) =>
      new DeveloperError(
        'leyyo.timeseries.wrong-class',
        'The time series connection of this name is of another class',
        {
          name,
          expected,
          actual: found.constructor.name,
          hint: 'timeseries.get(Class, name) checks that the connection of the name was created by that driver class.',
          fix: `Ask with the driver it was created with: timeseries.get(${found.constructor.name}, '${name}'), or ask for the name of a ${expected} connection.`,
        },
      ),
    duplicateName: (database) =>
      new DeveloperError(
        'leyyo.timeseries.duplicate-name',
        'A time series connection of this name is already attached',
        {
          name: database.name,
          hint: 'Time series connections are told apart by their names across every driver; a second one with the same name could not be found again.',
          fix: `Create the "${database.name}" setup once, or give the second one another name: ${database.constructor.name}.named('other-name').configure(...).`,
        },
      ),
  },
});
