import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { timeseries, TimeseriesUnavailableError } from '@leyyo/timeseries';
import { TimeseriesInflux } from '@leyyo/timeseries-influx';

/** Whether the InfluxDB 3 client was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// The real client, marked when it is loaded.
vi.mock('@influxdata/influxdb3-client', async (importOriginal) => {
  library.isLoaded = true;
  return importOriginal();
});

afterEach(() => {
  timeseries.$testReset();
});

describe('the library of the driver', () => {
  test('[timeseries-t182] importing and attaching the driver loads no @influxdata/influxdb3-client; opening the connection does', async () => {
    const db = TimeseriesInflux.create()
      .configure({ host: 'http://127.0.0.1:1', database: 'metrics', token: 'x' })
      .attach();
    assert.equal(library.isLoaded, false);
    await assert.rejects(db.connect(), TimeseriesUnavailableError);
    assert.equal(library.isLoaded, true);
  });
});
