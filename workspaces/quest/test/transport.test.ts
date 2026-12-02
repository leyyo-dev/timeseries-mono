import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { timeseries } from '@leyyo/timeseries';
import { TIMESERIES_QUEST_CONFIG, TimeseriesQuest } from '@leyyo/timeseries-quest';

afterEach(() => {
  timeseries.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

/** The private members of a connection the tests call. */
interface Internals {
  _configOf(): string;
  _sslOf(o: { host: string; ssl?: boolean }): unknown;
}

const OFF = { host: 'quest.internal', user: 'admin', password: 'p' };

describe('transport policy (common-1660)', () => {
  test('[timeseries-t175] off loopback ssl: false or unverified TLS is refused at attach in production; the default goes', () => {
    load('production');
    for (const [options, native] of [
      [{ ...OFF, ssl: false }, {}],
      [OFF, { pg: { ssl: { rejectUnauthorized: false } } }],
      [OFF, { sender: { tls_verify: 'unsafe_off' } }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => TimeseriesQuest.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      timeseries.$testReset();
    }
    TimeseriesQuest.create().configure(OFF).attach();
    TimeseriesQuest.create('ca')
      .configure(OFF)
      .native({ pg: { ssl: { ca: 'a private CA' } } })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[timeseries-t176] an exception with a reason is accepted in production, from the options or TIMESERIES_QUEST_INSECURE_REASON', () => {
    load('production', {
      TIMESERIES_QUEST_HOST: 'quest.internal',
      TIMESERIES_QUEST_SSL: 'false',
      TIMESERIES_QUEST_INSECURE_REASON: 'mTLS by the mesh',
    });
    const db = TimeseriesQuest.create().configure(TIMESERIES_QUEST_CONFIG).attach();
    db.$leyyo.options();
    TimeseriesQuest.create('legacy')
      .configure({ ...OFF, ssl: false, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'quest', name: 'main', address: 'quest.internal', tls: 'none' },
      { kind: 'quest', name: 'legacy', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(
      testTool.codeOf(() =>
        TimeseriesQuest.create('blank')
          .configure({ ...OFF, ssl: false, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[timeseries-t177] without ssl, both connections get verified TLS off loopback and none on loopback', () => {
    load('production');
    const off = TimeseriesQuest.create().configure(OFF).attach() as unknown as Internals;
    assert.equal(off._sslOf(OFF), true);
    assert.ok(off._configOf().startsWith('https::'));
    const local = TimeseriesQuest.create('local')
      .configure({ ...OFF, host: '127.0.0.1' })
      .attach() as unknown as Internals;
    assert.equal(local._sslOf({ host: '127.0.0.1' }), undefined);
    assert.ok(local._configOf().startsWith('http::'));
    testMatch.same(transportPolicy.exceptions(), []);
  });
});
