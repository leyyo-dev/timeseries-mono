import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { timeseries, TimeseriesUnavailableError } from '@leyyo/timeseries';
import { TimeseriesQuest } from '@leyyo/timeseries-quest';

// Runs against a real server when TIMESERIES_QUEST_HOST is set (ly-questdb), its HTTP port behind a
// proxy of the test; skipped otherwise.
const env = testTool.envOf('TIMESERIES_QUEST');
const host = env['host'];

/** A TCP proxy in front of the HTTP port that can stop listening and come back on its port. */
class HttpPort {
  port = 0;
  private _server: Server | undefined;
  private readonly _sockets = new Set<Socket>();

  async open(): Promise<void> {
    const server = createServer((inner) => {
      const outer = connect(Number(env['httpPort'] ?? 9000), host);
      for (const [from, to] of [
        [inner, outer],
        [outer, inner],
      ] as const) {
        this._sockets.add(from);
        from.on('error', () => undefined).on('close', () => to.destroy());
        from.pipe(to);
      }
    });
    server.listen(this.port, '127.0.0.1');
    await once(server, 'listening');
    this.port = (server.address() as AddressInfo).port;
    this._server = server;
  }

  async close(): Promise<void> {
    const server = this._server;
    this._server = undefined;
    this._sockets.forEach((s) => s.destroy());
    this._sockets.clear();
    if (server !== undefined) {
      server.close();
      await once(server, 'close');
    }
  }
}

describe.skipIf(host === undefined)('the HTTP port of the writes', () => {
  const http = new HttpPort();

  afterEach(async () => {
    timeseries.$testReset();
    await http.close();
  });

  const open = async (): Promise<TimeseriesQuest> => {
    await http.open();
    const db = TimeseriesQuest.create()
      .configure({
        host: host ?? '',
        httpPort: http.port,
        pgPort: Number(env['pgPort'] ?? 8812),
        user: env['user'],
        password: env['password'],
      })
      .native({ sender: { retry_timeout: 500 } })
      .attach();
    await db.connect();
    return db;
  };

  const point = { measurement: 'write_path', fields: { value: 1 } };

  test('[timeseries-t234] ping fails with TimeseriesUnavailableError while the HTTP port is closed, though queries run', async () => {
    const db = await open();
    await db.ping();
    await http.close();
    await assert.rejects(db.ping(), TimeseriesUnavailableError);
    await http.open();
    await db.connect();
    await db.ping();
    await db.close();
  });

  test('[timeseries-t235] writes to a closed HTTP port end soon as unavailable, those behind them too; they go on once it is back', async () => {
    const db = await open();
    await db.write([point]);
    await http.close();
    const startedAt = performance.now();
    const failed = await Promise.all(
      [1, 2, 3].map(() =>
        db.write([point]).then(
          () => undefined,
          (e: unknown) => e,
        ),
      ),
    );
    assert.ok(performance.now() - startedAt < 4000);
    assert.ok(failed.every((e) => e instanceof TimeseriesUnavailableError));
    await assert.rejects(db.write([point]), TimeseriesUnavailableError);
    await http.open();
    await db.connect();
    await db.write([point]);
    await db.close();
  }, 15_000);
});
