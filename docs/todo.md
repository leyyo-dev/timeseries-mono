# Later phases

- **Amazon Timestream** (`@leyyo/timeseries-aws`, `prv.2.9`): agreed 2026-11-07, next.
- **VictoriaMetrics** (`@leyyo/timeseries-victoria`): writes in the InfluxDB line protocol,
  queries in PromQL / MetricsQL over HTTP (through `@leyyo/http`). Decided 2026-11-07 that it
  belongs here as a database the application writes to; shipping the application's own metrics
  to it is the infra phase of `@leyyo/app-infra`.
- **TDengine and Apache IoTDB**: here (not in mqtt-mono), in a much later phase (2026-11-07);
  their Node.js clients are weak.
- **Common read API**: a range with downsampling (`avg`, `min`, `max`, `sum`, `count`, `first`,
  `last` per bucket), filtered by tags and grouped by tags, on every driver (`design.md` 12.1).
- **Retention and downsampling rules** as setup options (Redis `RETENTION`, Timescale policies),
  if they are wanted in Leyyo and not in migrations.
