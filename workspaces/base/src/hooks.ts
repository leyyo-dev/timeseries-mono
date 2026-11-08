import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the timeseries connections (`docs/hooks.md` of leyyo/common-mono): `opened` when a
 * connection opened, `closed` when it closed. Attached with the pool's `hook(...)`.
 */
export type TimeseriesHook = SourceHook;

/** The hooks attached to the pool; the base calls them, the pool attaches them. */
export const timeseriesHooks: HookSet<TimeseriesHook> = new HookSet<TimeseriesHook>(
  'timeseries',
  '@leyyo/timeseries',
);
