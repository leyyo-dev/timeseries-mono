import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries-victoria', () => import('@leyyo/timeseries-victoria'));
