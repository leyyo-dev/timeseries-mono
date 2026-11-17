# Later phases

- [1][nth] **Add TDengine and Apache IoTDB**: here (not in mqtt-mono), in a much later phase
  (2026-11-07); their Node.js clients are weak.
- [2][nth] **Range in Redis and VictoriaMetrics, in the database**: both read raw samples and the
  base aggregates them (`design.md` 7a). `TS.MRANGE ... AGGREGATION` and `*_over_time` with a step
  could do it there, if large ranges need it; their buckets and windows differ from the epoch
  buckets of `range`, so it needs care.
- [3][low] **Range options**: empty buckets filled (`fill`), several fields at once, `limit`.
- [4][low] **Retention and downsampling rules** as setup options (Redis `RETENTION`, Timescale
  policies), if they are wanted in Leyyo and not in migrations.
- [5][nth] **VictoriaMetrics export**: `/api/v1/export` answers JSON lines with a JSON content
  type, which `HttpClient` cannot parse; raw samples are read with a range selector (`m[30d]`) for
  now.

## Docs out of date (user, 2026-11-17)

Found while writing `docs/use-cases.md`; the code is right, the docs follow it.

- [6][mid] `docs/design.md` never mentions metrics; `base/src/metrics.ts` makes them.
