import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sqls } from '@leyyo/sql';
import { timeseries } from '@leyyo/timeseries';
import { TimeseriesPostgres } from '@leyyo/timeseries-postgres';
import { server } from './server.ts';

// Runs against a real server when TIMESERIES_POSTGRES_HOST (or SQL_POSTGRES_HOST) is set.
describe.skipIf(server === undefined)('a wide measurement', () => {
  test('[timeseries-t245] a batch that needs more parameters than a statement can have is written whole', async () => {
    const db = TimeseriesPostgres.create('wide')
      .configure({ host: '', database: '', user: '', ...server })
      .attach();
    await db.connect();
    const table = `wide_${String(Date.now())}`;
    const names = Array.from({ length: 19 }, (_, at) => `f${String(at)}`);
    try {
      await db.query(
        `CREATE TABLE ${table} (time TIMESTAMPTZ NOT NULL, ${names.map((n) => `${n} DOUBLE PRECISION`).join(', ')})`,
      );
      await db.write(
        Array.from({ length: 5000 }, (_, at) => ({
          measurement: table,
          fields: Object.fromEntries(names.map((n) => [n, at])),
          time: new Date(at * 1000),
        })),
      );
      const { rows } = await db.query<{ n: number; top: number }>(
        `SELECT count(*)::int AS n, max(f18) AS top FROM ${table}`,
      );
      assert.deepEqual(rows, [{ n: 5000, top: 4999 }]);
    } finally {
      await db.query(`DROP TABLE IF EXISTS ${table}`);
      await db.close();
      timeseries.$testReset();
      sqls.$testReset();
    }
  });
});
