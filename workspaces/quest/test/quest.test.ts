import { afterEach, describe, expect, it } from 'vitest';
import {
  timeseries,
  TimeseriesAuthenticationError,
  TimeseriesDatabaseError,
  TimeseriesQueryError,
  TimeseriesTimeoutError,
  TimeseriesUnavailableError,
} from '@leyyo/timeseries';
import { timeseriesSuite } from '@leyyo/timeseries/testing';
import {
  TimeseriesQuest,
  TimeseriesQuestConfig,
  type TimeseriesQuestOptions,
} from '@leyyo/timeseries-quest';
import { registry, Sealed } from '@leyyo/core';

// Runs against a real server when TIMESERIES_QUEST_HOST is set (with TIMESERIES_QUEST_HTTP_PORT,
// _PG_PORT, _USER, _PASSWORD as the server needs); skipped otherwise.
const host = process.env['TIMESERIES_QUEST_HOST'];
const env = (key: string): string | undefined => process.env[`TIMESERIES_QUEST_${key}`];
const server: TimeseriesQuestOptions = {
  host: host ?? '',
  ...(env('HTTP_PORT') === undefined ? {} : { httpPort: Number(env('HTTP_PORT')) }),
  ...(env('PG_PORT') === undefined ? {} : { pgPort: Number(env('PG_PORT')) }),
  ...(env('USER') === undefined ? {} : { user: env('USER') }),
  ...(env('PASSWORD') === undefined ? {} : { password: env('PASSWORD') }),
};

describe.skipIf(host === undefined)('[2] QuestDB server', () => {
  timeseriesSuite(2, {
    attach: (name, maxBatchPoints) => {
      return TimeseriesQuest.create(name)
        .configure({ ...server, ...(maxBatchPoints === undefined ? {} : { maxBatchPoints }) })
        .attach();
    },
    drop: async (db, m) => {
      await db.query(`DROP TABLE IF EXISTS ${m}`);
    },
    read: async (db, m) => {
      const result = await db
        .query<{ timestamp: Date; host: string; value: number }>(
          `SELECT timestamp, host, value FROM ${m} ORDER BY timestamp`,
        )
        .catch((e: unknown) => {
          // The table exists once the first point is written.
          if (e instanceof TimeseriesQueryError) {
            return { rows: [] };
          }
          throw e;
        });
      return result.rows.map((r) => ({
        time: r.timestamp.getTime(),
        host: r.host,
        value: r.value,
      }));
    },
    wrongQuery: (m) => `SELECT nope FROM ${m}`,
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    timeseries.$testReset();
  });

  it('[3.1.1] maps HTTP statuses of the sender, SQLSTATEs and socket errors', () => {
    const db = TimeseriesQuest.create().configure({ host: 'localhost' }).attach();
    const http = (status: number): Error =>
      new Error(`HTTP request failed, statusCode=${String(status)}, error=x`);
    expect(db.mapError(http(400))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(http(401))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(http(503))).toBeInstanceOf(TimeseriesUnavailableError);
    const pgError = (code: string, message = 'x'): Error =>
      Object.assign(new Error(message), { code });
    expect(db.mapError(pgError('28P01'))).toBeInstanceOf(TimeseriesAuthenticationError);
    expect(db.mapError(pgError('42601'))).toBeInstanceOf(TimeseriesQueryError);
    expect(db.mapError(pgError('57014'))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(http(504))).toBeInstanceOf(TimeseriesTimeoutError);
    expect(db.mapError(pgError('ECONNREFUSED'))).toBeInstanceOf(TimeseriesUnavailableError);
    expect(db.mapError(pgError('00000', 'table does not exist [table=x]'))).toBeInstanceOf(
      TimeseriesQueryError,
    );
    expect(db.mapError(new Error('boom'))).toBeInstanceOf(TimeseriesDatabaseError);
  });

  it('[3.1.2] a server that cannot be reached stops connect', async () => {
    const db = TimeseriesQuest.create()
      .configure({ host: '127.0.0.1', httpPort: 1, pgPort: 1 })
      .attach();
    await expect(db.connect()).rejects.toThrow(TimeseriesUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});

describe('[3.2] sealed fields', () => {
  it('[3.2.1] the connection fields are sealed, so a change while running never touches them; tuning fields stay open', () => {
    const sealed = registry
      .decoratorsOf(TimeseriesQuestConfig, { def: registry.get(Sealed) })
      .map((e) => e.member)
      .sort();
    expect(sealed).toEqual(['host', 'httpPort', 'password', 'pgPort', 'ssl', 'user']);
  });
});
