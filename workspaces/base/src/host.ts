import {
  connections,
  type ConnectionSpec,
  logger,
  Injectable,
  type Connection,
  healthChecks,
  OnBootstrap,
  OnShutdown,
} from '@leyyo/core';
import { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
import type { TimeseriesBase } from './base.ts';
import { timeseries } from './pool.ts';

const log = logger.named('leyyo.timeseries.TimeseriesHost');

// The pool with the methods the package uses itself.

/**
 * Puts the time series connections into the lifecycle: an eager connection
 * (`.configure({ eager: true })`, `TIMESERIES_<DRIVER>_EAGER`, `TIMESERIES_EAGER`, the memory
 * database by default) opens at bootstrap, any other on its first call; all close at shutdown.
 * Every connection gets a non-critical health check, `timeseries-<name>`, in `healthChecks` of
 * `@leyyo/core` (`UP` and idle until the connection opens), and `timeseriesMetrics` measures the operations; they run once
 * the application has plugged a health and metrics package into the core. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class TimeseriesHost {
  /**
   * Attaches the setups left without `.attach()`, reads the config of every connection (a wrong
   * config stops the start, opened or not), then opens the eager ones; any other opens on its first
   * call (its driver loads its library then). A required one that fails stops the start, an
   * optional one (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    timeseries.$leyyo.verify();
    const list = timeseries.list();
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await Promise.all(specs.map((s) => connections.start(s)));
    this._registerChecks();
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(database: TimeseriesBase): ConnectionSpec {
    return {
      area: 'timeseries',
      name: database.name,
      open: () => database.connect(),
      probe: () => connections.probe(database),
      unavailable: () => new TimeseriesUnavailableError({ database: database.name, op: 'down' }),
      direction: database.direction,
      isEager: database.$leyyo.isEager(),
    };
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the connection's name.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('timeseries');
    const list = timeseries.list();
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
    for (const database of timeseries.list()) {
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
