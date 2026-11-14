import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries-influx', () => import('@leyyo/timeseries-influx'));
