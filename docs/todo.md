# Later phases

- **TDengine and Apache IoTDB**: here (not in mqtt-mono), in a much later phase (2026-11-07);
  their Node.js clients are weak.
- **Common read API**: a range with downsampling (`avg`, `min`, `max`, `sum`, `count`, `first`,
  `last` per bucket), filtered by tags and grouped by tags, on every driver (`design.md` 12.1).
- **Retention and downsampling rules** as setup options (Redis `RETENTION`, Timescale policies),
  if they are wanted in Leyyo and not in migrations.
- **VictoriaMetrics export**: `/api/v1/export` answers JSON lines with a JSON content type, which
  `HttpClient` cannot parse; raw samples are read with a range selector (`m[30d]`) for now.
