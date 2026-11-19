import {
  connections,
  logger,
  Injectable,
  type Connection,
  healthChecks,
  OnBootstrap,
  OnShutdown,
} from '@leyyo/core';
import { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
import { timeseries, type TimeseriesPoolImpl } from './pool.ts';

const log = logger.named('leyyo.timeseries.TimeseriesHost');

// The pool with the methods the package uses itself.
const databasePool = timeseries as TimeseriesPoolImpl;

/**
 * Puts the time series connections into the lifecycle: they open at bootstrap and close at
 * shutdown. Every connection gets a non-critical health check, `timeseries-<name>`, in
 * `healthChecks` of `@leyyo/core`, and `timeseriesMetrics` measures the operations; they run once
 * the application has plugged a health and metrics package into the core. Joins the application when the package is imported; never call it yourself.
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
    this._registerChecks();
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

  /** A non-critical check per connection, registered once per process. */
  private _registerChecks(): void {
    for (const database of databasePool.list()) {
      const name = `timeseries-${database.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(database.name),
          check: () => database.ping(),
        });
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('timeseries', name);
    return connection === undefined ? {} : { connection };
  }
}
