import { builtin, registry } from '@leyyo/core';
import type { TimeseriesDatabase } from './database.ts';
import { timeseries, type TimeseriesDatabaseClass } from './pool.ts';

/** What `@InjectTimeseries` was given. */
interface InjectTimeseriesOptions {
  readonly cls?: TimeseriesDatabaseClass<TimeseriesDatabase>;
  readonly name?: string;
}

const injectTimeseriesDef = builtin('leyyo.timeseries.InjectTimeseries', () =>
  registry.define<InjectTimeseriesOptions>({
    fqn: 'leyyo.timeseries.InjectTimeseries',
    targets: ['accessor'],
    category: 'di',
    tags: ['timeseries'],
    replace: ({ cls, name }) => ({
      get: (): TimeseriesDatabase =>
        cls === undefined ? timeseries.get(name) : timeseries.get(cls, name),
    }),
  }),
);

/** The accessor decorator of `@InjectTimeseries`. */
type TimeseriesAccessorDecorator<T> = <This>(
  target: ClassAccessorDecoratorTarget<This, T>,
  context: ClassAccessorDecoratorContext<This, T>,
) => ClassAccessorDecoratorResult<This, T>;

/**
 * Injects a time series connection of the pool, read on every access, so the order of setup and
 * bootstrap does not matter: `@InjectTimeseries('metrics') accessor db!: TimeseriesDatabase`, typed
 * with `@InjectTimeseries(InfluxTimeseries, 'metrics') accessor influx!: InfluxTimeseries`.
 * Without a name it is `default`; a missing connection, or one of another class, throws on access.
 */
export const InjectTimeseries = injectTimeseriesDef.factory(
  <D extends TimeseriesDatabase = TimeseriesDatabase>(
    clsOrName?: TimeseriesDatabaseClass<D> | string,
    name?: string,
  ): TimeseriesAccessorDecorator<D> => {
    const options: InjectTimeseriesOptions =
      typeof clsOrName === 'string'
        ? { name: clsOrName }
        : clsOrName === undefined
          ? {}
          : { cls: clsOrName, ...(name === undefined ? {} : { name }) };
    return injectTimeseriesDef.decorate(options) as unknown as TimeseriesAccessorDecorator<D>;
  },
);
