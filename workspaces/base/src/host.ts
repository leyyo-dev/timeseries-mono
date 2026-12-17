import {
  connections,
  type ConnectionSpec,
  logger,
  Injectable,
  type Connection,
  healthChecks,
  OnBootstrap,
  OnShutdown,
  timeLimits,
  type HookCall,
} from '@leyyo/core';
import { TimeseriesUnavailableError } from './timeseries-unavailable.error.ts';
import type { TimeseriesBase } from './base.ts';
import { timeseries } from './pool.ts';

const log = logger.named('leyyo.timeseries.TimeseriesHost');
const DEFAULT_SHUTDOWN_MS = 10_000;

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
    await connections.startAll(specs);
    this._registerChecks();
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(database: TimeseriesBase): ConnectionSpec {
    return {
      area: 'timeseries',
      name: database.name,
      open: () => database.connect(),
      probe: () => connections.probe(database),
      unavailable: () =>
        new TimeseriesUnavailableError({
          connection: database.name,
          driver: database.tech,
          op: 'down',
        }),
      direction: database.direction,
      isEager: database.$leyyo.isEager(),
    };
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning with the connection's name.
   * One that does not close within half the hook's time (5 s when called outside the lifecycle) is
   * named in a warning with its area and connection; the others go on.
   */
  @OnShutdown()
  async close(call?: HookCall): Promise<void> {
    connections.stop('timeseries');
    // Half the hook's time per connection: a hung one is named here before the lifecycle gives up.
    const timeoutMs = Math.max(1, Math.floor((call?.timeoutMs ?? DEFAULT_SHUTDOWN_MS) / 2));
    // A close builds nothing: a setup left without .attach() was never started.
    await Promise.all(
      timeseries.$leyyo.attached().map(async (connection) => {
        // A failed close may lose data (a store that writes on close); it is never silent.
        const disconnecting = Promise.resolve()
          .then(() => connection.close())
          .catch((e: unknown) => {
            log.warn('a time series database failed to close', e, { database: connection.name });
          });
        if (await timeLimits.outlasts(disconnecting, timeoutMs)) {
          log.warn('a time series database did not close in time', {
            area: 'timeseries',
            connection: connection.name,
            timeoutMs,
          });
        }
      }),
    );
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
