import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { timeseries, TimeseriesUnavailableError } from '@leyyo/timeseries';
import { TimeseriesQuest } from '@leyyo/timeseries-quest';

/** Which libraries were loaded: the QuestDB client and the pg of @leyyo/sql-postgres. */
const library = vi.hoisted(() => ({ quest: false, pg: false }));

// The real libraries, marked when they are loaded.
vi.mock('@questdb/nodejs-client', async (importOriginal) => {
  library.quest = true;
  return importOriginal();
});
vi.mock('@leyyo/sql-postgres/sdk', async (importOriginal) => {
  library.pg = true;
  return importOriginal();
});

afterEach(() => {
  timeseries.$testReset();
});

describe('the libraries of the driver', () => {
  test('[timeseries-t183] importing and attaching the driver loads neither @questdb/nodejs-client nor pg; opening the connection loads both', async () => {
    const db = TimeseriesQuest.create()
      .configure({ host: '127.0.0.1', httpPort: 1, pgPort: 1 })
      .attach();
    assert.equal(library.quest, false);
    assert.equal(library.pg, false);
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(library.quest, true);
    assert.equal(library.pg, true);
  });
});
