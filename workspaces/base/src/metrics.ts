import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the time series base uses it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the time series base uses it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the time series base needs. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/** How an operation ended. */
export type OperationResult = 'ok' | 'error';

/**
 * The Prometheus metrics of the time series connections. Nothing is measured until the host
 * attaches them, which it does only when the application has imported `@leyyo/app-infra`.
 */
export interface TimeseriesMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /**
   * Counts an operation of a connection (`write`, `query`, `range`, `ping`) and how long it
   * took.
   */
  measured(connection: string, op: string, result: OperationResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class TimeseriesMetricsImpl implements TimeseriesMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = factory.createCounter({
      name: 'timeseries_operations_total',
      help: 'Operations of a time series connection, by how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = factory.createHistogram({
      name: 'timeseries_operation_duration_seconds',
      help: 'How long an operation of a time series connection took',
      labelNames: ['connection', 'op'],
    });
  }

  measured(connection: string, op: string, result: OperationResult, seconds: number): void {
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
