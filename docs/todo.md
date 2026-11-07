# Later phases

- **MongoDB** (`@leyyo/timeseries-mongo`): on the MongoDB driver of leyyo/document-mono, once it
  exists (the developer's decision, 2026-11-07). A point is a document of a time series
  collection (`timeField`, `metaField` for the tags); `hasQuery` is `false`, reads through
  `native` or the common read API.
- **Common read API**: a range with downsampling (`avg`, `min`, `max`, `sum`, `count`, `first`,
  `last` per bucket), filtered by tags and grouped by tags, on every driver (`design.md` 12.1).
- **Proposed drivers**: VictoriaMetrics, Amazon Timestream, TDengine, Apache IoTDB
  (`workspaces.md`).
- **Retention and downsampling rules** as setup options (Redis `RETENTION`, Timescale policies),
  if they are wanted in Leyyo and not in migrations.
