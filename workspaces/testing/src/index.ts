// The shared tests of the timeseries packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/timeseries/testing`.
import './leyyo/guard.ts';

export { timeseriesSuite, type TimeseriesSuiteRow, type TimeseriesSuiteTarget } from './suite.ts';
