// A D1Database stand-in over better-sqlite3 for tests: prepare/bind/first/all/
// run and batch, with batch as one transaction and foreign keys enforced, as
// on D1. Errors are thrown, not swallowed.

import Database from 'better-sqlite3';

export function fakeD1(raw: Database.Database) {
  raw.pragma('foreign_keys = ON');
  const calls = { statements: 0, batches: 0 };

  const prepare = (sql: string) => {
    let bound: unknown[] = [];
    const execute = () => {
      calls.statements++;
      const stmt = raw.prepare(sql);
      if (stmt.reader) return { results: stmt.all(...bound) as any[], success: true, meta: { changes: 0, last_row_id: 0 } };
      const info = stmt.run(...bound);
      return { results: [] as any[], success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
    };
    const api = {
      bind(...values: unknown[]) { bound = values; return api; },
      async first<T>() { return (execute().results[0] as T) ?? null; },
      async all<T>() { return execute() as { results: T[]; success: boolean; meta: any }; },
      async run() { return execute(); },
      __execute: execute,
    };
    return api;
  };

  return {
    calls,
    prepare,
    async batch(statements: any[]) {
      calls.batches++;
      raw.exec('BEGIN');
      try {
        const results = statements.map(s => s.__execute());
        raw.exec('COMMIT');
        return results;
      } catch (e) {
        if (raw.inTransaction) raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

/** Every data table's rows as the D1 API would return them, for comparing two databases. */
export function dumpDatabase(raw: Database.Database, skip: string[] = []): Record<string, unknown[]> {
  const tables = raw.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`
  ).all() as { name: string }[];
  const virtual = (raw.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL%'`
  ).all() as { name: string }[]).map(v => v.name);
  const dump: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    if (skip.includes(name) || virtual.some(v => name.startsWith(v + '_'))) continue;
    dump[name] = raw.prepare(`SELECT rowid AS __rowid__, * FROM "${name}" ORDER BY rowid`).all();
  }
  return dump;
}
