import {
  connections,
  logger,
  Injectable,
  type Connection,
  OnBootstrap,
  OnShutdown,
  packageGuard,
} from '@leyyo/core';
import { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
import { timeseriesMetrics } from './metrics.ts';
import { timeseries, type TimeseriesPoolImpl } from './pool.ts';

const log = logger.named('leyyo.timeseries');

// The pool with the methods the package uses itself.
const databasePool = timeseries as TimeseriesPoolImpl;

/**
 * Puts the time series connections into the lifecycle: they open at bootstrap and close at
 * shutdown. When the application has imported `@leyyo/app-infra`, every connection gets a
 * non-critical health check, `timeseries-<name>`, and `timeseriesMetrics` measures the operations.
 * Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class TimeseriesHost {
  /**
   * Attaches the setups left without `.attach()`, then opens every connection; a required one that
   * fails stops the start, an optional one (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    databasePool.verify();
    await Promise.all(
      databasePool.list().map((d) =>
        connections.open({
          area: 'timeseries',
          name: d.name,
          open: () => d.connect(),
          probe: () => (d.isConnected ? d.ping() : d.connect()),
          unavailable: () => new TimeseriesUnavailableError({ database: d.name, op: 'down' }),
        }),
      ),
    );
    await this._attachInfra();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the connection's name.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('timeseries');
    const list = databasePool.list();
    const results = await Promise.allSettled(list.map((d) => d.close()));
    // A failed close may lose data (a store that writes on close); it is never silent.
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('a time series database failed to close', r.reason, {
          database: list[index]?.name,
        });
      }
    });
  }

  /**
   * A check per connection and the metrics of `timeseriesMetrics`, when the application has
   * imported `@leyyo/app-infra`; it is never loaded from here, so an application without it gets
   * no infra endpoints.
   */
  private async _attachInfra(): Promise<void> {
    if (!packageGuard.has('@leyyo/app-infra')) {
      return;
    }
    const infra = await import('@leyyo/app-infra');
    timeseriesMetrics.attach(infra.metrics);
    for (const database of databasePool.list()) {
      const name = `timeseries-${database.name}`;
      if (!databasePool.checked.has(name)) {
        infra.health.register({
          name,
          critical: false,
          ...this._connectionOf(database.name),
          check: () => database.ping(),
        });
        databasePool.checked.add(name);
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('timeseries', name);
    return connection === undefined ? {} : { connection };
  }
}
