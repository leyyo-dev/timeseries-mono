import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { timeseries, TimeseriesQuotaError } from '@leyyo/timeseries';
import { TimeseriesQuest } from '@leyyo/timeseries-quest';

afterEach(() => {
  timeseries.$testReset();
});

/** A connection whose sends wait for `gate`, and the batches it sent. */
function heldOf(
  gate: Promise<void>,
  options: { maxWaitingPoints?: number } = {},
): {
  append: (points: readonly unknown[], signal: AbortSignal) => Promise<void>;
  sent: (readonly unknown[])[];
} {
  const sent: (readonly unknown[])[] = [];
  const db = TimeseriesQuest.create()
    .configure({ host: '127.0.0.1', ...options })
    .attach() as unknown as {
    _send(native: unknown, points: readonly unknown[]): Promise<void>;
    append(native: unknown, points: readonly unknown[], signal: AbortSignal): Promise<void>;
  };
  db._send = async (_native, points) => {
    sent.push(points);
    await gate;
  };
  return { append: (points, signal) => db.append({}, points, signal), sent };
}

describe('the batches that wait for the one before them', () => {
  test('[timeseries-t253] a write is refused before its first batch or not at all', async () => {
    const gate = Promise.withResolvers<undefined>();
    const { append, sent } = heldOf(gate.promise, { maxWaitingPoints: 5 });
    const begun = new AbortController().signal;
    const first = append([1, 2, 3], begun);
    await testTool.settle(1);
    const others = append(['a', 'b', 'c', 'd', 'e'], new AbortController().signal);
    // The next batch of the write that began: refused now, it would leave the first one behind.
    const second = append([4, 5, 6], begun);
    await assert.rejects(append(['new'], new AbortController().signal), TimeseriesQuotaError);
    gate.resolve(undefined);
    await Promise.all([first, others, second]);
    assert.deepEqual(sent, [
      [1, 2, 3],
      ['a', 'b', 'c', 'd', 'e'],
      [4, 5, 6],
    ]);
  });

  test('[timeseries-t244] one whose caller gave up meanwhile is not sent; more points than maxWaitingPoints are refused', async () => {
    const gate = Promise.withResolvers<undefined>();
    const { append, sent } = heldOf(gate.promise, { maxWaitingPoints: 5 });
    const live = new AbortController().signal;
    const first = append([0], live);
    await testTool.settle(1);
    const given = new AbortController();
    const late = append([1], given.signal);
    given.abort();
    const waiting = append([2, 3, 4], live);
    await assert.rejects(
      append(['over', 'over'], new AbortController().signal),
      TimeseriesQuotaError,
    );
    const last = append([5], live);
    gate.resolve(undefined);
    await Promise.all([first, late, waiting, last]);
    assert.deepEqual(sent, [[0], [2, 3, 4], [5]]);
    // Room again; one batch may always wait, also one over the limit.
    const running = append(['next'], live);
    await testTool.settle(1);
    await Promise.all([running, append([1, 2, 3, 4, 5, 6], live)]);
    assert.equal(sent.length, 5);
  });

  test('[timeseries-t250] a burst of many small writes waits; none is refused by default', async () => {
    const gate = Promise.withResolvers<undefined>();
    const { append, sent } = heldOf(gate.promise);
    const live = new AbortController().signal;
    const writes = Array.from({ length: 2000 }, (_, at) => append([at], live));
    gate.resolve(undefined);
    await Promise.all(writes);
    assert.equal(sent.length, 2000);
  });
});
