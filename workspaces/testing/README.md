<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
   ░██   ░██                                                     ░██
   ░██
░████████░██░█████████████  ░███████  ░███████  ░███████ ░██░████░██ ░███████  ░███████
   ░██   ░██░██   ░██   ░██░██    ░██░██       ░██    ░██░███    ░██░██    ░██░██
   ░██   ░██░██   ░██   ░██░█████████ ░███████ ░█████████░██     ░██░█████████ ░███████
   ░██   ░██░██   ░██   ░██░██              ░██░██       ░██     ░██░██              ░██
    ░████░██░██   ░██   ░██ ░███████  ░███████  ░███████ ░██     ░██ ░███████  ░███████

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 timeseries
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/timeseries-testing

The shared tests of the timeseries packages, on Vitest: every package built on `@leyyo/timeseries` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/timeseries-testing
```

```ts
import { timeseriesSuite } from '@leyyo/timeseries-testing';

timeseriesSuite(2, { attach, read });
```

`prepare`, `drop`, `settle` and `wrongQuery` are optional. `settle` is for a database that shows
written points a moment later and has a call for tests that shows them at once (VictoriaMetrics:
`/internal/force_flush`); the suite calls it after it wrote the points of its range tests, so a
range asked too early does not decide the result.

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/timeseries/testing`.

## Exports

- `timeseriesSuite`: the behaviour every time series driver must have; it writes into a measurement of its own, drops it and closes the connection at the end.

Types:

- `TimeseriesSuiteTarget`: what the suite runs on.
- `TimeseriesSuiteRow`: a point of the suite as the target reads it back.
