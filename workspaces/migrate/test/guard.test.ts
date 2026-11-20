import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/timeseries-migrate', () => import('@leyyo/timeseries-migrate'));
