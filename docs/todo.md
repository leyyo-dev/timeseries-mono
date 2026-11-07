# Later phases

- **TDengine and Apache IoTDB**: here (not in mqtt-mono), in a much later phase (2026-11-07);
  their Node.js clients are weak.
- **Range in Redis and VictoriaMetrics, in the database**: both read raw samples and the base
  aggregates them (`design.md` 7a). `TS.MRANGE ... AGGREGATION` and `*_over_time` with a step
  could do it there, if large ranges need it; their buckets and windows differ from the epoch
  buckets of `range`, so it needs care.
- **Range options**: empty buckets filled (`fill`), several fields at once, `limit`.
- **Retention and downsampling rules** as setup options (Redis `RETENTION`, Timescale policies),
  if they are wanted in Leyyo and not in migrations.
- **VictoriaMetrics export**: `/api/v1/export` answers JSON lines with a JSON content type, which
  `HttpClient` cannot parse; raw samples are read with a range selector (`m[30d]`) for now.
