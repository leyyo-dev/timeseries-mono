import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { cache } from '@leyyo/cache';
import {
  timeseries,
  TimeseriesAggregateItems,
  TimeseriesTimeoutError,
  type TimeseriesRange,
} from '@leyyo/timeseries';
import { TimeseriesRedis } from '@leyyo/timeseries-redis';

// Runs against a real server when TIMESERIES_REDIS_URL is set (ly-redis); skipped otherwise.
const url = testTool.envOf('TIMESERIES_REDIS')['url'];

/** A TCP proxy whose open connections can fall silent, as those of a frozen host; new ones work. */
async function proxyOf(target: URL): Promise<{ port: number; silence(): void }> {
  const pairs: [Socket, Socket][] = [];
  const server = createServer((inner) => {
    const outer = connect(Number(target.port), target.hostname);
    pairs.push([inner, outer]);
    inner.on('error', () => undefined).on('close', () => outer.destroy());
    outer.on('error', () => undefined).on('close', () => inner.destroy());
    inner.pipe(outer);
    outer.pipe(inner);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    pairs.flat().forEach((s) => s.destroy());
    server.close();
  });
  return {
    port: (server.address() as AddressInfo).port,
    silence: () => {
      for (const [inner, outer] of pairs) {
        inner.unpipe(outer);
        outer.unpipe(inner);
        inner.resume();
      }
    },
  };
}

describe.skipIf(url === undefined)('the limits of a Redis time series connection', () => {
  afterEach(() => {
    timeseries.$testReset();
    cache.$testReset();
  });

  test('[timeseries-t242] after a call without an answer the client is replaced, so the next call works', async () => {
    const target = new URL(url ?? '');
    const proxy = await proxyOf(new URL(target));
    target.port = String(proxy.port);
    const db = TimeseriesRedis.create('silent')
      .configure({ url: target.href, timeoutMs: 1500, commandTimeoutMs: 200 })
      .attach();
    await db.connect();
    const range: TimeseriesRange = {
      measurement: `silent_${String(Date.now())}`,
      field: 'value',
      from: new Date(0),
      to: new Date(1000),
    };
    assert.deepEqual(await db.range(range), []);
    proxy.silence();
    await assert.rejects(db.range(range), TimeseriesTimeoutError);
    await testTool.settle(1000);
    assert.deepEqual(await db.range(range), []);
    await db.close();
  });

  test('[timeseries-t243] buckets of many series are read in rounds, with the same result', async () => {
    const small = TimeseriesRedis.create('small')
      .configure({ url: url ?? '', maxRows: 30 })
      .attach();
    const large = TimeseriesRedis.create('large')
      .configure({ url: url ?? '' })
      .attach();
    await Promise.all([small.connect(), large.connect()]);
    const measurement = `rounds_${String(Date.now())}`;
    const minute = 60_000;
    try {
      await large.write(
        Array.from({ length: 30 }, (_, host) =>
          Array.from({ length: 12 }, (__, at) => ({
            measurement,
            tags: { host: String(host), side: host === 0 ? 'left' : 'right' },
            fields: { value: host + at },
            time: new Date((at + 1) * minute),
          })),
        ).flat(),
      );
      const whole = vi.spyOn(small.native.ts, 'mRangeWithLabels');
      const range = { measurement, field: 'value', from: new Date(0), to: new Date(40 * minute) };
      for (const fn of TimeseriesAggregateItems) {
        if (fn === 'first' || fn === 'last') {
          continue;
        }
        const one = { ...range, groupBy: ['side'], aggregate: { fn, everyMs: minute } };
        assert.deepEqual(await small.range(one), await large.range(one), fn);
      }
      assert.equal(whole.mock.calls.length, 0);
    } finally {
      const keys = await large.native.keys(`${measurement}:*`);
      if (keys.length > 0) {
        await large.native.del(keys);
      }
      await Promise.all([small.close(), large.close()]);
    }
  });
});
