import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** How an operation ended. */
export type OperationResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the time series connections, created through `metricFactory` of
 * `@leyyo/core` at their first use. Nothing is measured until the application plugs a metrics
 * package into the core.
 */
export interface TimeseriesMetrics {
  /**
   * Counts an operation of a connection (`write`, `query`, `range`, `ping`) and how long it
   * took.
   */
  measured(connection: string, op: string, result: OperationResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so they are created again at their next use. */
  $testReset(): void;
}

class TimeseriesMetricsImpl implements TimeseriesMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  /** Creates the metrics through `metricFactory` of `@leyyo/core` at their first use. */
  private _create(): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = metricFactory.createCounter({
      name: 'timeseries_operations_total',
      help: 'Operations of a time series connection, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = metricFactory.createHistogram({
      name: 'timeseries_operation_duration_seconds',
      help: 'How long an operation of a time series connection took',
      labelNames: ['connection', 'op'],
    });
  }

  measured(connection: string, op: string, result: OperationResult, seconds: number): void {
    this._create();
    this._operations?.inc({ connection, op, result });
    this._duration?.observe({ connection, op }, seconds);
  }

  $testReset(): void {
    this._operations = undefined;
    this._duration = undefined;
  }
}

/** The metrics of the time series connections of the process. */
export const timeseriesMetrics: TimeseriesMetrics = new TimeseriesMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.timeseries.metrics', () => {
  timeseriesMetrics.$testReset();
});
