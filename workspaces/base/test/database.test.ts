import { afterEach, describe, expect, it } from 'vitest';
import type { DeveloperError } from '@leyyo/core';
import { Injectable, stereotypes } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  InjectTimeseries,
  TimeseriesDatabaseError,
  TimeseriesHost,
  TimeseriesQueryError,
  TimeseriesQuotaError,
  TimeseriesUnavailableError,
  timeseries,
  type TimeseriesBase,
  type TimeseriesPoint,
} from '@leyyo/timeseries';
import { fakeLibraryError, FakeTimeseries, OtherTimeseries } from './fake.ts';

/** A point of `cpu` at the given second of 2026. */
function cpu(second: number): TimeseriesPoint {
  return {
    measurement: 'cpu',
    tags: { host: 'a' },
    fields: { value: second },
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  };
}

afterEach(() => {
  timeseries.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.3] gets a connection typed by its class, and checks the class', () => {
    const main = FakeTimeseries.create('main').configure({}).attach();
    expect(timeseries.get(FakeTimeseries, 'main')).toBe(main);
    expect(testTool.codeOf(() => timeseries.get(OtherTimeseries, 'main'))).toBe(
      'leyyo.timeseries.wrong-class',
    );
  });

  it('[3.1.5] an attached connection has the stereotype `timeseries`, its driver the sub-kind', () => {
    const main = FakeTimeseries.create('main').configure({}).attach();
    expect(stereotypes.of(main)?.kind).toBe('timeseries');
    expect(stereotypes.of(main)?.sub).toBe('fake');
  });
});

describe('[3.2] setup', () => {
  it('[3.2.2] each method is called once', () => {
    expect(testTool.codeOf(() => FakeTimeseries.create('a').configure({}).configure({}))).toBe(
      'leyyo.timeseries.repeated-option',
    );
  });

  it('[3.2.3] .configure(...) is required; the memory database reads no config', () => {
    expect(testTool.codeOf(() => FakeTimeseries.create('a').attach())).toBe(
      'leyyo.timeseries.missing-options',
    );
    expect(
      testTool.codeOf(() => FakeTimeseries.create('b').configure('leyyo.x.Config').attach()),
    ).toBe('leyyo.timeseries.no-config');
    const db = FakeTimeseries.create('c').configure({ maxBatchPoints: 5 }).attach();
    expect(db.options).toEqual({ maxBatchPoints: 5 });
    const owned = FakeTimeseries.create('d').configure({}).$leyyo.build();
    expect(timeseries.find('d')).toBeUndefined();
    expect(owned.$leyyo.options()).toEqual({});
  });

  it('[3.2.4] a name is kebab-case; maxBatchPoints is a positive integer', () => {
    expect(testTool.codeOf(() => FakeTimeseries.create('Main').configure({}).attach())).toBe(
      'leyyo.timeseries.invalid-name',
    );
    expect(
      testTool.codeOf(() => FakeTimeseries.create('a').configure({ maxBatchPoints: 0 }).attach()),
    ).toBe('leyyo.timeseries.invalid-option');
  });
});

describe('[3.3] host', () => {
  it('[3.3.3] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeTimeseries.create('broken').configure({}).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new TimeseriesHost().connect());
    expect(error).toBeInstanceOf(TimeseriesDatabaseError);
    expect((error as TimeseriesDatabaseError).params).toMatchObject({
      database: 'broken',
      op: 'connect',
    });
  });
});

describe('[3.4] write', () => {
  it('[3.4.1] passes the points to the driver, a missing time set to now', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const before = Date.now();
    await db.write([cpu(1), { measurement: 'cpu', fields: { value: 2 } }]);
    const [batch] = db.native.batches;
    expect(batch?.[0]).toEqual(cpu(1));
    expect(batch?.[1]?.time.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('[3.4.2] splits the points into batches of maxBatchPoints', async () => {
    const db = FakeTimeseries.create().configure({ maxBatchPoints: 2 }).attach();
    await db.connect();
    await db.write([cpu(1), cpu(2), cpu(3), cpu(4), cpu(5)]);
    expect(db.native.batches.map((b) => b.length)).toEqual([2, 2, 1]);
  });

  it('[3.4.3] does nothing for no points; writes nothing before connect', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await expect(db.write([cpu(1)])).rejects.toThrow(TimeseriesUnavailableError);
    expect(testTool.codeOf(() => db.native)).toBe('leyyo.timeseries.not-open');
    await db.connect();
    await db.write([]);
    expect(db.native.batches).toEqual([]);
  });

  it('[3.4.4] refuses a point without a measurement or fields', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const empty = await testTool.rejectionOf(
      db.write([cpu(1), { measurement: 'cpu', fields: {} }]),
    );
    expect((empty as DeveloperError).code).toBe('leyyo.timeseries.invalid-point');
    const unnamed = await testTool.rejectionOf(
      db.write([{ measurement: '', fields: { value: 1 } }]),
    );
    expect((unnamed as DeveloperError).code).toBe('leyyo.timeseries.invalid-point');
    expect(db.native.batches).toEqual([]);
  });

  it('[3.4.5] maps the errors of the library with the operation `write`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const original = fakeLibraryError('quota', 'too many points');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.write([cpu(1)]));
    expect(error).toBeInstanceOf(TimeseriesQuotaError);
    expect((error as TimeseriesQuotaError).params).toMatchObject({
      database: 'main',
      op: 'write',
    });
    expect((error as TimeseriesQuotaError).$causes).toContain(original);
  });
});

describe('[3.5] query and errors', () => {
  it('[3.5.1] passes the query and its parameters to the driver', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.next = { rows: [{ value: 1 }] };
    const result = await db.query('SELECT value FROM cpu WHERE host = $host', { host: 'a' });
    expect(result).toEqual({ rows: [{ value: 1 }] });
    expect(db.native.calls).toEqual([
      { text: 'SELECT value FROM cpu WHERE host = $host', params: { host: 'a' } },
    ]);
  });

  it('[3.5.2] runs nothing before connect; a database without queries refuses them', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await expect(db.query('SELECT 1')).rejects.toThrow(TimeseriesUnavailableError);
    const none = FakeTimeseries.create('none').configure({ hasQuery: false }).attach();
    await none.connect();
    const error = await testTool.rejectionOf(none.query('SELECT 1'));
    expect((error as DeveloperError).code).toBe('leyyo.timeseries.no-query');
  });

  it('[3.5.3] maps the errors of the library with the operation `query`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.next = fakeLibraryError('query', 'syntax');
    const error = await testTool.rejectionOf(db.query('SELEC 1'));
    expect(error).toBeInstanceOf(TimeseriesQueryError);
    expect((error as TimeseriesQueryError).params).toMatchObject({ op: 'query' });
  });

  it('[3.5.4] an unknown error is TimeseriesDatabaseError; an error of the platform stays', () => {
    const db = FakeTimeseries.create().configure({}).attach();
    expect(db.mapError(fakeLibraryError('other'))).toBeInstanceOf(TimeseriesDatabaseError);
    const own = new TimeseriesUnavailableError({ database: 'x', op: 'y' });
    expect(db.mapError(own)).toBe(own);
  });
});

describe('[3.6] injection', () => {
  it('[3.6.1] injects a connection by its name and by its class', () => {
    @Injectable()
    class MetricService {
      @InjectTimeseries() accessor main!: TimeseriesBase;
      @InjectTimeseries('metrics') accessor metrics!: TimeseriesBase;
      @InjectTimeseries(FakeTimeseries, 'metrics') accessor typed!: FakeTimeseries;
      @InjectTimeseries(OtherTimeseries, 'metrics') accessor wrong!: OtherTimeseries;
    }
    const service = new MetricService();
    const main = FakeTimeseries.create().configure({}).attach();
    const metrics = FakeTimeseries.create('metrics').configure({}).attach();
    expect(service.main).toBe(main);
    expect(service.metrics).toBe(metrics);
    expect(service.typed).toBe(metrics);
    expect(testTool.codeOf(() => service.wrong)).toBe('leyyo.timeseries.wrong-class');
  });
});

describe('[3.7] range', () => {
  /** A raw row at the given second of 2026. */
  const row = (second: number, host: string, value: number) => ({
    time: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
    tags: { host },
    value,
  });
  const from = new Date(Date.UTC(2026, 0, 1));
  const to = new Date(Date.UTC(2026, 0, 2));

  it('[3.7.1] refuses a wrong range before it reaches the driver', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const wrong = [
      { measurement: '', field: 'v', from, to },
      { measurement: 'm', field: 'v', from: to, to: from },
      { measurement: 'm', field: 'v', from, to, groupBy: [''] },
      { measurement: 'm', field: 'v', from, to, aggregate: { fn: 'avg' as const, everyMs: 1.5 } },
      {
        measurement: 'm',
        field: 'v',
        from,
        to,
        aggregate: { fn: 'median' as unknown as 'avg', everyMs: 1000 },
      },
    ];
    for (const range of wrong) {
      const error = await testTool.rejectionOf(db.range(range));
      expect((error as DeveloperError).code).toBe('leyyo.timeseries.invalid-range');
    }
    expect(db.native.ranges).toEqual([]);
  });

  it('[3.7.2] aggregates raw rows of the driver into epoch buckets, per groupBy series', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    db.native.rows = [row(9, 'b', 5), row(1, 'a', 1), row(4, 'a', 3), row(6, 'a', 10)];
    const series = await db.range({
      measurement: 'm',
      field: 'v',
      from,
      to,
      groupBy: ['host'],
      aggregate: { fn: 'last', everyMs: 5000 },
    });
    expect(
      series.map((s) => [s.tags, s.points.map((p) => [p.time.getUTCSeconds(), p.value])]),
    ).toEqual([
      [
        { host: 'a' },
        [
          [0, 3],
          [5, 10],
        ],
      ],
      [{ host: 'b' }, [[5, 5]]],
    ]);
  });

  it('[3.7.3] maps the errors of the driver with the operation `range`', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await expect(db.range({ measurement: 'm', field: 'v', from, to })).rejects.toThrow(
      TimeseriesUnavailableError,
    );
    await db.connect();
    db.native.next = fakeLibraryError('query', 'no such table');
    const error = await testTool.rejectionOf(db.range({ measurement: 'm', field: 'v', from, to }));
    expect(error).toBeInstanceOf(TimeseriesQueryError);
    expect((error as TimeseriesQueryError).params).toMatchObject({ op: 'range' });
  });

  it('[3.7.4] refuses where and groupBy names that are not label names, and empty where values', async () => {
    const db = FakeTimeseries.create().configure({}).attach();
    await db.connect();
    const wrong = [
      { where: { 'tenant!': 'a' } },
      { where: { 'tenant=a,b': 'a' } },
      { where: { '': 'a' } },
      { where: { tenant: '' } },
      { groupBy: ['host name'] },
      { groupBy: ['1host'] },
    ];
    for (const extra of wrong) {
      const error = await testTool.rejectionOf(
        db.range({ measurement: 'm', field: 'v', from, to, ...extra }),
      );
      expect((error as DeveloperError).code).toBe('leyyo.timeseries.invalid-range');
    }
    expect(db.native.ranges).toEqual([]);
    await db.range({
      measurement: 'm',
      field: 'v',
      from,
      to,
      where: { _tenant_1: 'a,b' },
      groupBy: ['Host_2'],
    });
    expect(db.native.ranges).toHaveLength(1);
  });
});
