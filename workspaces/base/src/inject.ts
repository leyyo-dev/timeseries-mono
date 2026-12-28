import { builtin, connections, registry } from '@leyyo/core';
import type { TimeseriesBase } from './base.ts';
import { timeseries, type TimeseriesBaseClass } from './pool.ts';
import { FQN } from './leyyo/namespace.ts';

/** What `@InjectTimeseries` was given. */
interface InjectTimeseriesOptions {
  readonly cls?: TimeseriesBaseClass<TimeseriesBase>;
  readonly name?: string;
}

const injectTimeseriesDef = builtin(FQN.of('InjectTimeseries'), () =>
  registry.define<InjectTimeseriesOptions, 'accessor'>({
    fqn: FQN.of('InjectTimeseries'),
    targets: ['accessor'],
    category: 'di',
    tags: ['timeseries'],
    replace: ({ cls, name }) => ({
      get(this: object): TimeseriesBase {
        const database = cls === undefined ? timeseries.get(name) : timeseries.get(cls, name);
        // The class that injects it uses it (`usedBy` of /infra/ready).
        connections.find('timeseries', database.name)?.use(this.constructor.name);
        return database;
      },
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
 * bootstrap does not matter: `@InjectTimeseries('metrics') accessor db!: TimeseriesBase`, typed
 * with `@InjectTimeseries(TimeseriesInflux, 'metrics') accessor influx!: TimeseriesInflux`.
 * Without a name it is `main`; a missing connection, or one of another class, throws on access.
 */
export const InjectTimeseries = injectTimeseriesDef.factory(
  <D extends TimeseriesBase = TimeseriesBase>(
    clsOrName?: TimeseriesBaseClass<D> | string,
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
