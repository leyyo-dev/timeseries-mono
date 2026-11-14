import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries-mongo', () => import('@leyyo/timeseries-mongo'));
