// The restore sequence, as run from the Database page. Each step is one small
// request to /api/restore; this module decides the order and keeps the totals.
// It has no browser dependencies so the whole sequence can be tested against
// the real endpoint code.

import type { PartResult, RestoreError, TableCounts } from './restore';

/** Sends one request to /api/restore and returns its JSON, throwing on an error. */
export type RestorePost = (body: Record<string, unknown>) => Promise<any>;

export interface RestoreProgress {
  phase: 'compare' | 'delete' | 'upsert' | 'verify' | 'finish';
  round: number;
  done: number;
  total: number;
}

export type TableTotals = Record<string, TableCounts>;

export interface Comparison {
  tables: TableTotals;
  /** Rows that would change: differing + missing from the database + not in the backup. */
  differences: number;
  skipped: string[];
}

export interface RestoreOutcome {
  /** True when the database matches the backup afterwards. */
  clean: boolean;
  rounds: number;
  deleted: number;
  inserted: number;
  updated: number;
  remaining: Comparison;
  errors: RestoreError[];
}

/** A restore that leaves differences is repeated: rows waiting on a parent row go in on the next pass. */
const MAX_ROUNDS = 3;

function addCounts(into: TableTotals, from: Record<string, TableCounts>) {
  for (const [table, counts] of Object.entries(from)) {
    const total = (into[table] ||= { same: 0, changed: 0, missing: 0, extra: 0, deleted: 0, inserted: 0, updated: 0, failed: 0 });
    for (const key of Object.keys(counts) as (keyof TableCounts)[]) total[key] += counts[key];
  }
}

const differencesIn = (tables: TableTotals) =>
  Object.values(tables).reduce((sum, t) => sum + t.changed + t.missing + t.extra, 0);

/** How the database differs from the backup. Writes nothing. */
export async function compareBackup(
  post: RestorePost,
  name: string,
  parts: number,
  onProgress?: (p: RestoreProgress) => void,
  phase: 'compare' | 'verify' = 'compare',
  round = 1
): Promise<Comparison> {
  const tables: TableTotals = {};
  const skipped = new Set<string>();
  for (let part = 1; part <= parts; part++) {
    const result = (await post({ action: 'part', name, part, mode: 'compare' })) as PartResult;
    addCounts(tables, result.tables);
    result.skipped.forEach(t => skipped.add(t));
    onProgress?.({ phase, round, done: part, total: parts });
  }
  return { tables, differences: differencesIn(tables), skipped: [...skipped] };
}

/** Make the database match the backup, then check that it does. */
export async function restoreBackup(
  post: RestorePost,
  name: string,
  parts: number,
  onProgress?: (p: RestoreProgress) => void
): Promise<RestoreOutcome> {
  const written: TableTotals = {};
  let errors: RestoreError[] = [];
  let remaining: Comparison = { tables: {}, differences: 0, skipped: [] };
  let rounds = 0;
  let previous = Infinity;

  while (rounds < MAX_ROUNDS) {
    rounds++;
    errors = [];

    // Remove rows the backup does not have, from the tables that reference others first
    for (let part = parts; part >= 1; part--) {
      const result = (await post({ action: 'part', name, part, mode: 'delete' })) as PartResult;
      addCounts(written, result.tables);
      errors.push(...result.errors);
      onProgress?.({ phase: 'delete', round: rounds, done: parts - part + 1, total: parts });
    }

    // Add and correct rows, referenced tables first. A part may take several calls.
    for (let part = 1; part <= parts; part++) {
      let cursor: { skip: number } | null = null;
      do {
        const result = (await post({ action: 'part', name, part, mode: 'upsert', cursor })) as PartResult;
        addCounts(written, result.tables);
        errors.push(...result.errors);
        cursor = result.more;
      } while (cursor);
      onProgress?.({ phase: 'upsert', round: rounds, done: part, total: parts });
    }

    remaining = await compareBackup(post, name, parts, onProgress, 'verify', rounds);
    // Stop when it matches, or when another pass is making no headway
    if (remaining.differences === 0 || remaining.differences >= previous) break;
    previous = remaining.differences;
  }

  const total = (key: 'deleted' | 'inserted' | 'updated') =>
    Object.values(written).reduce((sum, t) => sum + t[key], 0);
  const outcome: RestoreOutcome = {
    clean: remaining.differences === 0,
    rounds,
    deleted: total('deleted'),
    inserted: total('inserted'),
    updated: total('updated'),
    remaining,
    errors: remaining.differences === 0 ? [] : errors.slice(0, 20),
  };

  onProgress?.({ phase: 'finish', round: rounds, done: 0, total: 1 });
  await post({
    action: 'finish',
    name,
    summary: {
      clean: outcome.clean, rounds, deleted: outcome.deleted, inserted: outcome.inserted,
      updated: outcome.updated, remainingDifferences: remaining.differences,
    },
  });
  onProgress?.({ phase: 'finish', round: rounds, done: 1, total: 1 });
  return outcome;
}
