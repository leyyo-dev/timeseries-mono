/**
 * The InfluxDB 3 client the connections use, for applications that need it:
 * `import { influxdb } from '@leyyo/timeseries-influx/sdk'`. Kept out of the main entry, so
 * importing the driver loads no library; the driver loads it when a connection opens. The only
 * InfluxDB 3 client of the process.
 */
export * as influxdb from '@influxdata/influxdb3-client';
