import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries', () => import('@leyyo/timeseries'));
