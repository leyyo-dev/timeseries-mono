import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/timeseries-quest', () => import('@leyyo/timeseries-quest'));
