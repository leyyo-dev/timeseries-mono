import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries-postgres', () => import('@leyyo/timeseries-postgres'));
