import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { timeseries } from '@leyyo/timeseries';
import { TIMESERIES_VICTORIA_CONFIG, TimeseriesVictoria } from '@leyyo/timeseries-victoria';

afterEach(() => {
  timeseries.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

const OFF = { url: 'http://victoria.internal:8428', user: 'app', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[timeseries-t178] the HttpClient refuses http:// off loopback in production when the connection opens; insecure and TIMESERIES_VICTORIA_INSECURE_REASON let it through; loopback is untouched', async () => {
    config.load({
      sources: [
        testTool.source({
          DEPLOY_ENV: 'production',
          TIMESERIES_VICTORIA_URL: 'http://victoria.internal:8428',
          TIMESERIES_VICTORIA_INSECURE_REASON: 'mTLS by the mesh',
        }),
      ],
    });
    const refused = TimeseriesVictoria.create('refused').configure(OFF).attach();
    assert.equal(await testTool.rejectionCodeOf(refused.connect()), 'leyyo.core.transport.refused');
    // No HTTP provider is attached: these get past the policy and fail on the first request.
    for (const db of [
      TimeseriesVictoria.create().configure(TIMESERIES_VICTORIA_CONFIG).attach(),
      TimeseriesVictoria.create('legacy')
        .configure({
          ...OFF,
          url: 'http://victoria-legacy.internal:8428',
          insecure: { reason: 'legacy server on a closed network' },
        })
        .attach(),
      TimeseriesVictoria.create('local')
        .configure({ ...OFF, url: 'http://127.0.0.1:8428' })
        .attach(),
    ]) {
      assert.notEqual(await testTool.rejectionCodeOf(db.connect()), 'leyyo.core.transport.refused');
    }
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'http', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'http', tls: 'none', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
  });
});
