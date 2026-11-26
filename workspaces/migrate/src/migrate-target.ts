import { DeveloperError, tasks } from '@leyyo/core';
import {
  migrateLease,
  type LeaseStore,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
  MigrateLeaseLostError,
} from '@leyyo/migrate';
import type { TimeseriesBase } from '@leyyo/timeseries';

/** The record of the lease: `{owner}|{until}`. */
export const TIMESERIES_MIGRATE_LEASE_KEY = 'leyyo-migrate:lease';
/** The record of the history, on a database with records: a JSON object, a field per step. */
export const TIMESERIES_MIGRATE_HISTORY_KEY = 'leyyo-migrate:history';
/** The kinds of steps, as the fields of the history start. */
const KINDS: readonly MigrateKind[] = ['migration', 'seed'];

/** A step in the history. */
interface HistoryEntry {
  readonly name: string;
  readonly checksum: string | null;
  readonly appliedAt: string;
  readonly durationMs: number;
}

/** Where the history is: read with what was read, written from it. */
interface HistoryStore {
  read(): Promise<{
    readonly raw: string | undefined;
    readonly entries: Readonly<Record<string, HistoryEntry>>;
  }>;
  write(raw: string | undefined, next: string): Promise<void>;
}

/** The entries of a history text. */
function entriesOf(raw: string | undefined): Readonly<Record<string, HistoryEntry>> {
  return raw === undefined ? {} : (JSON.parse(raw) as Record<string, HistoryEntry>);
}

/**
 * The lease of a database's migrations: a record (`setRecordIf` of `@leyyo/search`, written
 * atomically in each database's own way), taken while it is missing or its holder's time is up,
 * moved on only from the value read. Its time is the clock of the process that wrote it.
 */
class TimeseriesLeaseStore implements LeaseStore {
  constructor(private readonly _database: TimeseriesBase) {}

  async take(owner: string, until: number): Promise<boolean> {
    const state = `${owner}|${String(until)}`;
    if (await this._database.setRecordIf(TIMESERIES_MIGRATE_LEASE_KEY, undefined, state)) {
      return true;
    }
    const now = await this._database.getRecord(TIMESERIES_MIGRATE_LEASE_KEY);
    if (now === undefined || Number(now.slice(now.lastIndexOf('|') + 1)) > Date.now()) {
      // Given up just now (the next poll takes it), or still held.
      return false;
    }
    return this._database.setRecordIf(TIMESERIES_MIGRATE_LEASE_KEY, now, state);
  }

  async renew(owner: string, until: number): Promise<boolean> {
    const now = await this._database.getRecord(TIMESERIES_MIGRATE_LEASE_KEY);
    if (now?.startsWith(`${owner}|`) !== true) {
      return false;
    }
    return this._database.setRecordIf(
      TIMESERIES_MIGRATE_LEASE_KEY,
      now,
      `${owner}|${String(until)}`,
    );
  }

  async release(owner: string): Promise<void> {
    const now = await this._database.getRecord(TIMESERIES_MIGRATE_LEASE_KEY);
    if (now?.startsWith(`${owner}|`) === true) {
      await this._database.setRecordIf(TIMESERIES_MIGRATE_LEASE_KEY, now, undefined);
    }
  }
}

/**
 * The migrations of one time series database. On a database with atomic records (`hasRecords`:
 * PostgreSQL, MongoDB, Redis, memory) the history is a record and the lock a lease record
 * (`migrateLease` of `@leyyo/migrate` over `setRecordIf`), so pods may run them at start. On one
 * with plain records only (InfluxDB, QuestDB) nothing keeps two processes apart, so they run only
 * from a task (`leyyo run timeseries.migrate`, one process of a deploy job), the history written
 * with `setRecord` in a store with no retention. VictoriaMetrics keeps no records: its migrations
 * fail with `leyyo.timeseries.no-records` (decided 2026-11-20; its retention is a server flag).
 * Steps are code; a failing step may leave part of its work done (and not recorded): steps are
 * written to run again.
 */
export class TimeseriesMigrateTarget implements MigrateTarget<TimeseriesBase> {
  readonly area = 'timeseries';
  readonly tech: string;
  readonly name: string;

  constructor(private readonly _database: TimeseriesBase) {
    this.tech = _database.tech;
    this.name = _database.name;
  }

  /**
   * Holds the lease of the database while `work` runs (none on a database without records, which
   * runs only in a task), the history read from its record or its document.
   * @throws {DeveloperError} `leyyo.timeseries.migrate.task-only` on a database without records outside
   * a task.
   */
  async locked<T>(work: (session: MigrateSession<TimeseriesBase>) => Promise<T>): Promise<T> {
    if (this._database.hasRecords) {
      const store = this._recordHistory();
      return migrateLease.hold(
        new TimeseriesLeaseStore(this._database),
        (held) =>
          work(
            this._session(store, () => {
              held.check();
            }),
          ),
        { connection: `${this.tech}/${this.name}` },
      );
    }
    if (!this._database.hasPlainRecords) {
      // VictoriaMetrics: the base refuses it with leyyo.timeseries.no-records.
      await this._database.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY);
    }
    if (!tasks.isTask) {
      throw new DeveloperError(
        'leyyo.timeseries.migrate.task-only',
        `The migrations of ${this.tech} (${this.name}) run only from a task`,
        {
          database: this.name,
          tech: this.tech,
          hint: `${this.tech} has no conditional write, so nothing keeps two pods that start together from running the same step; one process of a deploy job runs them instead (decided 2026-11-20).`,
          fix: `Run them with \`leyyo run timeseries.migrate\` (and timeseries.seed) in a job before the pods start, and leave TIMESERIES_MIGRATE_ON_START and TIMESERIES_SEED_ON_START off for an application on ${this.tech}.`,
        },
      );
    }
    return work(this._session(this._plainHistory(), () => undefined));
  }

  /** The history as a record of the database. */
  private _recordHistory(): HistoryStore {
    return {
      read: async () => {
        const raw = await this._database.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY);
        return { raw, entries: entriesOf(raw) };
      },
      write: async (raw, next) => {
        // Only the holder of the lease writes the history; the compare guards all the same.
        if (!(await this._database.setRecordIf(TIMESERIES_MIGRATE_HISTORY_KEY, raw, next))) {
          // Another runner wrote the history since it was read: the lease no longer guards this
          // run, so it stops; the step stays unrecorded and runs again on the next run.
          throw new MigrateLeaseLostError({ connection: `${this.tech}/${this.name}` });
        }
      },
    };
  }

  /** The history as a plain record, written by the one process of a task. */
  private _plainHistory(): HistoryStore {
    return {
      read: async () => {
        const raw = await this._database.getRecord(TIMESERIES_MIGRATE_HISTORY_KEY);
        return { raw, entries: entriesOf(raw) };
      },
      write: async (_raw, next) => {
        await this._database.setRecord(TIMESERIES_MIGRATE_HISTORY_KEY, next);
      },
    };
  }

  /** The session of the database over a history; `check` stops a step once the lease is lost. */
  private _session(history: HistoryStore, check: () => void): MigrateSession<TimeseriesBase> {
    return {
      applied: async () => this._rowsOf((await history.read()).entries),
      apply: async (step: MigrateStep<TimeseriesBase>): Promise<number> => {
        // Another process may hold the lease by now: no step runs without it.
        check();
        const startedAt = Date.now();
        await step.run?.(this._database);
        const durationMs = Date.now() - startedAt;
        const { raw, entries } = await history.read();
        const next: Record<string, HistoryEntry> = {
          ...entries,
          [`${step.kind}:${String(step.version)}`]: {
            name: step.name,
            checksum: step.checksum ?? null,
            appliedAt: new Date(startedAt).toISOString(),
            durationMs,
          },
        };
        check();
        await history.write(raw, JSON.stringify(next));
        return durationMs;
      },
    };
  }

  /** The rows of the database from the history. */
  private _rowsOf(entries: Readonly<Record<string, HistoryEntry>>): readonly MigrateHistoryRow[] {
    return Object.entries(entries).flatMap(([field, entry]) => {
      const [kind, version] = field.split(':');
      if (!KINDS.includes(kind as MigrateKind) || version === undefined) {
        return [];
      }
      return [
        {
          kind: kind as MigrateKind,
          version: Number(version),
          name: entry.name,
          checksum: entry.checksum,
        },
      ];
    });
  }
}
